import type { RefObject } from 'react';

import isElectron from 'is-electron';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';

import { createPlaybackRecovery } from './playback-recovery';
import { playerHandoff } from './player-handoff';

import { eventEmitter } from '/@/renderer/events/event-emitter';
import { usePlayerEvents } from '/@/renderer/features/player/audio-player/hooks/use-player-events';
import { getSongUrl } from '/@/renderer/features/player/audio-player/hooks/use-stream-url';
import { AudioPlayer, PlayerOnProgressProps } from '/@/renderer/features/player/audio-player/types';
import { useRadioStore } from '/@/renderer/features/radio/hooks/use-radio-player';
import { getMpvProperties } from '/@/renderer/features/settings/components/playback/mpv-properties';
import {
    setMpvInitialized,
    useAuthStore,
    useMpvInitialized,
    usePlaybackSettings,
    usePlayerActions,
    usePlayerSong,
    usePlayerStore,
    useSettingsStore,
    useTimestampStoreBase,
} from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { ServerType } from '/@/shared/types/domain-types';
import { PlayerStatus, PlayerType } from '/@/shared/types/types';

export interface MpvPlayerEngineHandle extends AudioPlayer {}

interface MpvPlayerEngineProps {
    isMuted: boolean;
    isTransitioning: boolean;
    onEnded: () => void;
    onProgress: (e: PlayerOnProgressProps) => void;
    playerRef: RefObject<MpvPlayerEngineHandle | null>;
    playerStatus: PlayerStatus;
    preservePitch?: boolean;
    speed?: number;
    volume: number;
}

const mpvPlayer = isElectron() ? window.api.mpvPlayer : null;
const mpvPlayerListener = isElectron() ? window.api.mpvPlayerListener : null;
const ipc = isElectron() ? window.api.ipc : null;

const PROGRESS_UPDATE_INTERVAL = 250;

export const MpvPlayerEngine = (props: MpvPlayerEngineProps) => {
    const {
        isMuted,
        isTransitioning,
        onEnded,
        onProgress,
        playerRef,
        playerStatus,
        preservePitch,
        speed,
        volume,
    } = props;

    const [internalVolume, setInternalVolume] = useState(volume / 100 || 0);
    const isInitialized = useMpvInitialized();
    const currentSong = usePlayerSong();

    const progressIntervalRef = useRef<NodeJS.Timeout | null>(null);
    const hasPopulatedQueueRef = useRef<boolean>(false);
    const isMountedRef = useRef<boolean>(true);
    const [initializationTick, setInitializationTick] = useState(0);

    const { mpvAudioDeviceId, transcode } = usePlaybackSettings();
    const mpvExtraParameters = useSettingsStore((store) => store.playback.mpvExtraParameters);
    const mpvProperties = useSettingsStore((store) => store.playback.mpvProperties);
    const [reloadTrigger, setReloadTrigger] = useState(0);

    const [recovery] = useState(() =>
        createPlaybackRecovery({
            pause: () => usePlayerStore.getState().mediaPause(),
            play: () => mpvPlayer?.play(),
            prepare: async (position, active) => {
                const { currentSong } = usePlayerStore.getState().getPlayerData();
                if (!mpvPlayer || !currentSong) return false;
                try {
                    const { transcode } = useSettingsStore.getState().playback;
                    const url = await getSongUrl(currentSong, transcode, true);
                    if (
                        !url ||
                        !active() ||
                        !(await mpvPlayer.restoreTrack(url, position)) ||
                        !active()
                    )
                        return false;
                    const { nextSong } = usePlayerStore.getState().getPlayerData();
                    if (nextSong && nextSong.id !== currentSong.id) {
                        const next = await getSongUrl(nextSong, transcode, true);
                        if (
                            active() &&
                            nextSong._uniqueId ===
                                usePlayerStore.getState().getPlayerData().nextSong?._uniqueId
                        )
                            mpvPlayer.setQueueNext(next);
                    }
                    return active();
                } catch {
                    logger.warn('MPV track recovery unavailable');
                    return false;
                }
            },
            read: readLocalTrack,
        }),
    );

    useEffect(() => {
        const handleMpvReload = () => {
            recovery.reset();
            setMpvInitialized(false);
            setReloadTrigger((prev) => prev + 1);
        };

        const handleMpvReconnect = () => {
            if (
                useRadioStore.getState().currentStreamUrl ||
                useAuthStore.getState().currentServer?.type !== ServerType.NAVIDROME
            ) {
                handleMpvReload();
                return;
            }
            if (navigator.onLine) recovery.reconnect();
            else recovery.interrupted();
        };
        const online = () => {
            if (recovery.waiting) recovery.reconnect();
        };
        const unsubscribe = useAuthStore.subscribe(({ currentServer }, prev) => {
            if (
                prev.currentServer?.id !== currentServer?.id ||
                prev.currentServer?.username !== currentServer?.username ||
                prev.currentServer?.url !== currentServer?.url
            )
                recovery.reset();
        });
        window.addEventListener('offline', recovery.interrupted);
        window.addEventListener('online', online);

        eventEmitter.on('MPV_RELOAD', handleMpvReload);
        // The main process notifies us after the OS resumes from sleep, since the
        // stream mpv had open is likely on a now-dead connection.
        mpvPlayerListener?.rendererMpvReconnect(handleMpvReconnect);

        return () => {
            unsubscribe();
            recovery.reset();
            window.removeEventListener('offline', recovery.interrupted);
            window.removeEventListener('online', online);
            eventEmitter.off('MPV_RELOAD', handleMpvReload);
            ipc?.removeAllListeners('renderer-mpv-reconnect');
        };
    }, [recovery]);

    // Start the mpv instance on startup
    useEffect(() => {
        isMountedRef.current = true;
        setMpvInitialized(false);
        let isCancelled = false;

        const initializeMpv = async () => {
            // Reset initialization state
            hasPopulatedQueueRef.current = false;

            // Initialize mpv with fresh state
            const properties: Record<string, any> = {
                ...getMpvProperties(mpvProperties),
                'audio-pitch-correction': preservePitch === false ? 'no' : 'yes',
                speed: speed,
                volume: volume,
            };

            const extraParameters: string[] = [...mpvExtraParameters];

            const audioDevice = mpvAudioDeviceId?.trim() || 'auto';
            extraParameters.push(`--audio-device=${audioDevice}`);

            const initResult = await mpvPlayer?.initialize({
                extraParameters,
                properties,
            });
            if (isCancelled) return;

            // A failed launch must not be treated as ready. The main process has
            // already emitted the fallback event and returns a serializable error.
            if (!mpvPlayer || !initResult?.success) {
                logger.error('MPV initialization failed', {
                    error: initResult?.error ?? 'MPV API unavailable',
                    rejectedParameters: initResult?.rejectedParameters,
                    rejectedProperties: initResult?.rejectedProperties,
                });
                return;
            }

            // Apply EQ and compressor filters after MPV has initialized. The main
            // process validates the numeric settings before building the af value.
            const { compressor, equalizer } = useSettingsStore.getState().playback;
            const filterResult = await mpvPlayer.setAudioFilters(equalizer, compressor);
            if (isCancelled) return;
            if (!filterResult.success) {
                logger.warn('MPV audio filters could not be applied', {
                    error: filterResult.error,
                });
            }

            // After initialization, populate the queue if currentSrc is available
            // Don't override queue if radio is active
            const radioState = useRadioStore.getState();

            if (!radioState.currentStreamUrl) {
                const playerData = usePlayerStore.getState().getPlayerData();
                let currentSongUrl: string | undefined;
                let nextSongUrl: string | undefined;
                try {
                    currentSongUrl = playerData.currentSong
                        ? await getSongUrl(playerData.currentSong, transcode, true)
                        : undefined;
                    nextSongUrl = playerData.nextSong
                        ? await getSongUrl(playerData.nextSong, transcode, true)
                        : undefined;
                } catch (err) {
                    logger.error('mpv re-init: getSongUrl failed, queue left unpopulated', {
                        error: err,
                    });
                }

                if (isCancelled) return;
                if (currentSongUrl && !hasPopulatedQueueRef.current) {
                    const isDifferentNextSong =
                        playerData.nextSong &&
                        playerData.nextSong.id !== playerData.currentSong?.id;
                    const safeNextSongUrl = isDifferentNextSong ? nextSongUrl : undefined;
                    const shouldPause =
                        usePlayerStore.getState().player.status !== PlayerStatus.PLAYING;
                    mpvPlayer.setQueue(currentSongUrl, safeNextSongUrl, shouldPause);
                    hasPopulatedQueueRef.current = true;
                    let seekToAfterInit = -1;
                    if (playerHandoff.pendingLocalSeek > 0 && isMountedRef.current) {
                        seekToAfterInit = playerHandoff.pendingLocalSeek;
                        playerHandoff.pendingLocalSeek = -1;
                    }
                    await new Promise((r) => setTimeout(r, 400));
                    if (!isCancelled && isMountedRef.current) {
                        setInitializationTick((t) => t + 1);
                        if (seekToAfterInit > 0) {
                            setTimeout(() => {
                                if (!isCancelled && isMountedRef.current) {
                                    mpvPlayer.seekTo(seekToAfterInit);
                                }
                            }, 800);
                        }
                    }
                }
            }

            if (!isCancelled) {
                setMpvInitialized(true);
            }
        };

        initializeMpv().catch((error) => {
            if (!isCancelled) logger.error('MPV initialization failed', { error });
        });

        return () => {
            isCancelled = true;
            isMountedRef.current = false;
            // Quit mpv on unmount
            mpvPlayer?.quit();
            setMpvInitialized(false);
            hasPopulatedQueueRef.current = false;
        };
        // Note: volume, speed, preservePitch, and transcode are intentionally not in dependencies.
        // Volume speed, and preservePitch changes are handled by separate useEffects below to avoid
        // reinitializing the entire player. Transcode changes are handled by queue
        // update callbacks in usePlayerEvents.
        // reloadTrigger is included to allow manual reload via MPV_RELOAD event.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mpvExtraParameters, mpvProperties, mpvAudioDeviceId, reloadTrigger]);

    // Update volume
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        const vol = volume / 100 || 0;
        queueMicrotask(() => {
            setInternalVolume(vol);
        });
        mpvPlayer.volume(volume);
    }, [isInitialized, volume]);

    // Update mute status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        mpvPlayer.mute(isMuted);
    }, [isInitialized, isMuted]);

    // Update speed/playback rate
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (!speed) {
            return;
        }

        void mpvPlayer.setProperties({ speed });
    }, [isInitialized, speed]);

    // Update pitch correction status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (preservePitch === false) {
            void mpvPlayer.setProperties({ 'audio-pitch-correction': 'no' });
        } else {
            void mpvPlayer.setProperties({ 'audio-pitch-correction': 'yes' });
        }
    }, [isInitialized, preservePitch]);

    // Handle play/pause status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (playerStatus === PlayerStatus.PLAYING) {
            if (!recovery.waiting) mpvPlayer.play();
        } else {
            mpvPlayer.pause();
        }
    }, [initializationTick, isInitialized, playerStatus, recovery]);

    const hasCurrentSong = !!currentSong?.id;

    // Set up progress tracking
    useEffect(() => {
        if (progressIntervalRef.current) {
            clearInterval(progressIntervalRef.current);
        }
        if (!hasCurrentSong) {
            return;
        }
        let cancelled = false;

        if (playerStatus !== PlayerStatus.PLAYING) {
            return;
        }

        const updateProgress = async () => {
            if (!mpvPlayer || cancelled) {
                return;
            }

            try {
                const time = await mpvPlayer.getCurrentTime();
                if (time !== undefined && !cancelled) {
                    onProgress({
                        played: time / (time + 10),
                        playedSeconds: time,
                    });
                }
            } catch {
                // Catch
            }
        };
        progressIntervalRef.current = setInterval(updateProgress, PROGRESS_UPDATE_INTERVAL);
        updateProgress();
        return () => {
            cancelled = true;
            if (progressIntervalRef.current) {
                clearInterval(progressIntervalRef.current);
                progressIntervalRef.current = null;
            }
        };
    }, [hasCurrentSong, isTransitioning, onProgress, playerStatus]);

    const { mediaAutoNext } = usePlayerActions();

    useEffect(() => {
        if (!mpvPlayerListener) {
            return;
        }

        const handleOnAutoNext = () => {
            mediaAutoNext();
            handleMpvAutoNext(transcode);
        };

        const handleTrackEnded = () => {
            const { player } = usePlayerStore.getState();
            // mpv often emits `stopped` before this event, which already set STOPPED
            // via mediaStop. Still run mediaAutoNext so end-of-queue seek/reset runs.
            if (player.status !== PlayerStatus.PLAYING && player.status !== PlayerStatus.STOPPED) {
                return;
            }

            mediaAutoNext();
        };

        mpvPlayerListener.rendererAutoNext(handleOnAutoNext);
        mpvPlayerListener.rendererTrackEnded(handleTrackEnded);

        return () => {
            ipc?.removeAllListeners('renderer-player-auto-next');
            ipc?.removeAllListeners('renderer-player-track-ended');
        };
    }, [mediaAutoNext, onEnded, transcode]);

    usePlayerEvents(
        {
            onCurrentSongChange: recovery.changed,
            onMediaNext: () => {
                replaceMpvQueue(transcode);
            },
            onMediaPrev: () => {
                replaceMpvQueue(transcode);
            },
            onNextSongInsertion: async (song) => {
                const radioState = useRadioStore.getState();

                if (radioState.currentStreamUrl) {
                    return;
                }

                const nextSongUrl = song ? await getSongUrl(song, transcode, true) : undefined;
                mpvPlayer?.setQueueNext(nextSongUrl);
            },
            onPlayerPlay: () => {
                replaceMpvQueue(transcode);
            },
            onPlayerSeekToTimestamp: recovery.reset,
            onPlayerStatus: recovery.changed,
            onPlayerStop: recovery.reset,
            onQueueCleared: recovery.reset,
            onQueueRestored: () => {
                replaceMpvQueue(transcode);
            },
        },
        [transcode, recovery],
    );

    useImperativeHandle<MpvPlayerEngineHandle, MpvPlayerEngineHandle>(playerRef, () => ({
        decreaseVolume(by: number) {
            const newVol = Math.max(0, internalVolume - by / 100);
            setInternalVolume(newVol);
            if (mpvPlayer) {
                mpvPlayer.volume(newVol * 100);
            }
        },
        increaseVolume(by: number) {
            const newVol = Math.min(1, internalVolume + by / 100);
            setInternalVolume(newVol);
            if (mpvPlayer) {
                mpvPlayer.volume(newVol * 100);
            }
        },
        pause() {
            if (mpvPlayer) {
                mpvPlayer.pause();
            }
        },
        play() {
            if (mpvPlayer) {
                if (!recovery.waiting) mpvPlayer.play();
            }
        },
        seekTo(seekTo: number) {
            if (mpvPlayer) {
                mpvPlayer.seekTo(seekTo);
            }
        },
        setVolume(vol: number) {
            const volDecimal = vol / 100 || 0;
            setInternalVolume(volDecimal);
            if (mpvPlayer) {
                mpvPlayer.volume(vol);
            }
        },
    }));

    return <div id="mpv-player-engine" style={{ display: 'none' }} />;
};

MpvPlayerEngine.displayName = 'MpvPlayerEngine';

async function handleMpvAutoNext(transcode: {
    bitrate?: number | undefined;
    enabled: boolean;
    format?: string | undefined;
}) {
    const storeStatus = usePlayerStore.getState().player?.status;
    if (storeStatus !== PlayerStatus.PLAYING) {
        return;
    }
    const playerData = usePlayerStore.getState().getPlayerData();
    const nextSongUrl = playerData.nextSong
        ? await getSongUrl(playerData.nextSong, transcode, true)
        : undefined;
    mpvPlayer?.autoNext(nextSongUrl);
}

function readLocalTrack() {
    const server = useAuthStore.getState().currentServer;
    const { getPlayerData, player } = usePlayerStore.getState();
    const { currentSong } = getPlayerData();
    if (
        server?.type !== ServerType.NAVIDROME ||
        !currentSong ||
        currentSong._serverId !== server.id ||
        useRadioStore.getState().currentStreamUrl ||
        useSettingsStore.getState().playback.type !== PlayerType.LOCAL
    )
        return null;
    return {
        position: useTimestampStoreBase.getState().timestamp,
        server: server.id,
        status: player.status,
        track: currentSong._uniqueId,
    };
}

async function replaceMpvQueue(transcode: {
    bitrate?: number | undefined;
    enabled: boolean;
    format?: string | undefined;
}) {
    // Don't override queue if radio is active
    const radioState = useRadioStore.getState();

    if (radioState.currentStreamUrl) {
        return;
    }

    const playerData = usePlayerStore.getState().getPlayerData();
    const currentSongUrl = playerData.currentSong
        ? await getSongUrl(playerData.currentSong, transcode, true)
        : undefined;
    const isDifferentNextSong =
        playerData.nextSong && playerData.nextSong.id !== playerData.currentSong?.id;
    const nextSongUrl = isDifferentNextSong
        ? await getSongUrl(playerData.nextSong!, transcode, true)
        : undefined;
    mpvPlayer?.setQueue(currentSongUrl, nextSongUrl, false);
}
