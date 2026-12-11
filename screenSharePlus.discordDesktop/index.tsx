/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import definePlugin, { PluginNative } from "@utils/types";
import type { ApplicationStream, CodecInfo, MediaEngineConnection } from "@vencord/discord-types";
import { findByCodeLazy, findByPropsLazy } from "@webpack";
import { ApplicationStreamingSettingsStore, ApplicationStreamingStore, FluxDispatcher, MediaEngineStore, Menu, React, RTCConnectionStore, SelectedChannelStore, showToast, useEffect, UserStore, VoiceActions } from "@webpack/common";

import { CaptureMenu, renderAutoWatchMenuItem, renderViewerZoomSpeedMenuItem } from "./controls";
import { openPreparationProgress } from "./progress";
import { canResumeInChannel, changeRetention, FOLLOW_SOURCE_ID, FOLLOW_SOURCE_NAME, pauseRetention, queueResume, rememberScreenshare, startRetention, stopRetainedStream, stopRetention, updateRetentionTimeout, voiceChannelSelected } from "./retain";
import { rememberIgnoredMonitors, settings } from "./settings";

interface StreamBitrate {
    bitrateMin: number;
    bitrateMax: number;
    bitrateTarget?: number;
}

interface MonitorMenuProps {
    id?: string;
    menuItemProps: {
        onMouseEnter?(event: React.MouseEvent): void;
        onMouseLeave?(event: React.MouseEvent): void;
    };
}

interface CaptureSource {
    id: string;
    name: string;
    url: string;
}

interface SourceEvent {
    settings: { context?: string; desktopSettings?: { sourceId: string; }; } | null;
}

interface StreamStartEvent {
    type: "STREAM_START";
    sourceId?: string;
    sourceName?: string;
    guildId?: string | null;
    channelId?: string;
    sound?: boolean;
    previewDisabled?: boolean;
    [key: string]: unknown;
}

const Native = VencordNative.pluginHelpers.ScreenSharePlus as PluginNative<typeof import("./native")>;
const logger = new Logger("ScreenSharePlus");
const SOURCE_ID = FOLLOW_SOURCE_ID;
const SOURCE_NAME = FOLLOW_SOURCE_NAME;
const SoundshareStore: { getPidFromDesktopSource(id: string): number | null; } = findByPropsLazy("getPidFromDesktopSource");
const watchStream: (stream: ApplicationStream, options: { forceMultiple: boolean; noFocus: boolean; }) => void =
    findByCodeLazy('type:"STREAM_WATCH"', ".forceMultiple", ".noFocus");

let autoWatchRunning = false;
let autoWatchChannelId: string | undefined;
let seenStreams = new Set<string>();

function pauseRetentionOnPageHide() {
    pauseRetention();
}

function queueAutoWatch() {
    if (!autoWatchRunning || !settings.plain.autoWatchStreams) return;
    FluxDispatcher.wait(() => {
        if (!autoWatchRunning || !settings.plain.autoWatchStreams) return;
        const channelId = SelectedChannelStore.getVoiceChannelId();
        if (channelId !== autoWatchChannelId) {
            autoWatchChannelId = channelId;
            seenStreams.clear();
        }
        if (!channelId || !RTCConnectionStore.isConnected() || RTCConnectionStore.getChannelId() !== channelId) return;
        const userId = UserStore.getCurrentUser()?.id;
        if (!userId) return;

        const streams = ApplicationStreamingStore.getAllApplicationStreamsForChannel(channelId);
        const previouslySeen = seenStreams;
        seenStreams = new Set(streams.map(stream => stream.ownerId));
        for (const stream of streams) {
            if (stream.ownerId !== userId && !previouslySeen.has(stream.ownerId)
                && !ApplicationStreamingStore.getActiveStreamForApplicationStream(stream))
                watchStream(stream, { forceMultiple: true, noFocus: true });
        }
    });
}

let following = false;
let captureChannelId: string | undefined;
let generation = 0;
let displayId: string | undefined;
let sourceId: string | undefined;
let intervalId: ReturnType<typeof setInterval> | undefined;
let startTimeout: ReturnType<typeof setTimeout> | undefined;
let updating = false;
let videoSwitchSourceId: string | undefined;
let compositorSourceId: string | undefined;
let audioSourceId: string | undefined;
let preparedIgnoredMonitors: string[] | undefined;

function stopFollowing() {
    following = false;
    captureChannelId = undefined;
    generation++;
    displayId = undefined;
    sourceId = undefined;
    videoSwitchSourceId = undefined;
    compositorSourceId = undefined;
    audioSourceId = undefined;
    preparedIgnoredMonitors = undefined;
    void Native.stopCompositor().catch((error: unknown) => logger.warn("Could not close the prepared screen share.", error));
    if (intervalId !== undefined) {
        clearInterval(intervalId);
        intervalId = undefined;
    }
    if (startTimeout !== undefined) {
        clearTimeout(startTimeout);
        startTimeout = undefined;
    }
}

function stopCapture(message: string) {
    stopFollowing();
    VoiceActions.setGoLiveSource({ context: "stream" });
    showToast(message);
}

async function followCursor() {
    if (updating) return;
    updating = true;
    const currentGeneration = generation;

    try {
        const ignoredMonitors = settings.plain.ignoredMonitors;
        let result = await Native.getCursorSource(displayId, ignoredMonitors);
        if (currentGeneration !== generation || !following) return;
        if (ignoredMonitors !== settings.plain.ignoredMonitors) return;
        if (!result.success) {
            stopCapture(`ScreenSharePlus stopped sharing. ${result.error}`);
            return;
        }
        if (compositorSourceId !== undefined) {
            const transition = await Native.setCompositorMonitor(result.displayId, ignoredMonitors);
            if (currentGeneration !== generation || !following) return;
            if (transition.success) {
                displayId = result.displayId;
                return;
            }
            logger.warn(transition.error);
            result = await Native.getCursorSource(undefined, ignoredMonitors);
            if (currentGeneration !== generation || !following) return;
            if (!result.success) {
                stopCapture(`ScreenSharePlus stopped sharing. ${result.error}`);
                return;
            }
        }
        if (result.sourceId === null) return;
        const source = MediaEngineStore.getGoLiveSource();
        if (source?.desktopSource == null) {
            return;
        }
        displayId = result.displayId;
        sourceId = result.sourceId;
        if (source.desktopSource.id.split(":")[1] === sourceId.split(":")[1]) return;

        const { preset, soundshareEnabled } = ApplicationStreamingSettingsStore.getState();
        videoSwitchSourceId = sourceId;
        VoiceActions.setGoLiveSource({
            context: "stream",
            desktopSettings: { sourceId, sound: soundshareEnabled },
            qualityOptions: { preset, ...source.quality }
        });
        if (audioSourceId !== undefined) {
            compositorSourceId = undefined;
            audioSourceId = undefined;
            void Native.stopCompositor().catch((error: unknown) => logger.warn("Could not close the prepared screen share.", error));
        }
    } catch (error) {
        if (currentGeneration !== generation) return;
        logger.error("Could not switch the shared monitor.", error);
        stopCapture("ScreenSharePlus stopped sharing because it could not switch monitors.");
    } finally {
        updating = false;
    }
}

export default definePlugin({
    name: "ScreenSharePlus",
    description: "Adds capture controls, cursor-following screen sharing, and adjustable viewer zoom speed.",
    authors: [EquicordDevs.nobody],
    tags: ["Media", "Voice"],
    settings,

    contextMenus: {
        "stream-context"(children) {
            children.push(
                <Menu.MenuGroup key="vc-screenshare-plus-viewer-controls">
                    {renderAutoWatchMenuItem()}
                    {renderViewerZoomSpeedMenuItem()}
                </Menu.MenuGroup>
            );
        }
    },

    patches: [
        {
            find: '"MenuCheckboxItem"',
            replacement: {
                match: /function \i\((\i)\)\{(?=.{0,450}?"MenuCheckboxItem")/,
                replace: "$&$1=$self.monitorHoverProps(arguments[0]);"
            }
        },
        {
            find: 'navId:"manage-streams"',
            replacement: {
                match: /(\i\.\i),\{(?=[^{}]{0,250}?navId:"manage-streams")/,
                replace: "$self.CaptureMenu,{MenuComponent:$1,"
            }
        },
        {
            find: 'navId:"stream-options"',
            replacement: {
                match: /(\i\.\i),\{(?=[^{}]{0,250}?navId:"stream-options")/,
                replace: "$self.CaptureMenu,{MenuComponent:$1,"
            }
        },
        {
            find: "this.getDefaultGoliveQuality()",
            replacement: {
                match: /(?<=applyQualityConstraints\(\i,\i\)\{let \i=)this\.getQuality\(\i\)/,
                replace: "$self.overrideBitrate($&,this.isStreamContext)"
            }
        },
        {
            find: "}setDesktopEncodingOptions(",
            group: true,
            replacement: [
                {
                    match: /null==(\i)&&\(\i=.{0,100}?\);(?=let \i=\{width:)/,
                    replace: "$&$1=$self.maximumBitrate($1);"
                },
                {
                    match: /setDesktopEncodingOptions\(\i,\i,\i\)\{/,
                    replace: '$&if(this.context==="stream"&&this.keyframeInterval===0)this.setKeyframeInterval(2000);'
                },
                {
                    match: /setKeyframeInterval\((\i)\)\{/,
                    replace: '$&if(this.context==="stream"&&$1===0)$1=2000;'
                }
            ]
        },
        {
            find: "lastOverrideCodecDenylist.length",
            replacement: {
                match: /let (\i)=\i\((\i)\),\i=this\.lastOverrideCodecDenylist\.length>0;/,
                replace: "$&$1=$self.selectCodec($1,$2,this.context);"
            }
        },
        {
            find: '"2026-09-single-cpu-copy"',
            replacement: {
                match: /(\i)(?=&&\(\i\+=",singleCpuCopy"\))/,
                replace: "($1=$self.allowSingleCpuCopy($1,this.context,this.getVoiceParticipantType()))"
            }
        },
        {
            find: "streamerPaused()",
            replacement: {
                match: /streamerPaused\(\)\{/,
                replace: "$&if($self.keepPreview())return false;"
            }
        },
        {
            find: "StreamTile",
            replacement: {
                match: /\i\.\i\.isFocused\(\)/,
                replace: "($self.keepPreview()||$&)"
            }
        },
        {
            find: "WheelEvent.DOM_DELTA_PIXEL",
            replacement: {
                match: /(?<=\*\*)\(0,\i\.clamp\)\(\i\.current\/\d+,-1,1\)(?=,\i\(\i\),"wheel"\))/,
                replace: "$self.scaleViewerZoomStep($&)"
            }
        },
        {
            find: '"--custom-zoom-scale"',
            replacement: {
                match: /(return\(0,\i\.jsx\)\("div",\{ref:(\i),className:.{0,100}?\]:(\i)&&\i,.{0,120}?)onWheel:(\i),(?=onClick:\i,children:)/,
                replace: "$self.useViewerZoomWheel($2,$3,$4);$1"
            }
        },
        {
            find: 'push("NOT_POPPED_OUT")',
            replacement: {
                match: /(?<=\.HIDDEN_STREAM\|\|)null==\i\.streamId\|\|(?=\i\.isPoppedOut\|\|\i\.push\("FILTERED"\))/,
                replace: ""
            }
        },
        {
            find: /streamKey:\i\.id,enableZoom:/,
            replacement: {
                match: /(\i)=((\i)\.type===\i\.\i\.STREAM)&&(\i)(?=;return.{0,125}?enableZoom:\1[,}])/,
                replace: "$1=$2&&($4||$3.streamId!=null)"
            }
        },
        {
            find: "Can't get desktop sources outside of native app",
            replacement: {
                match: /Promise\.all\(\i\)\.then\(\i=>\i\(\)\(\i\)\)/,
                replace: "$self.addSources($&)"
            }
        },
        {
            find: '"startStreamWithSource"',
            replacement: {
                match: /async function \i\((\i),\i\)\{/,
                replace: "$&$1=await $self.prepareSource(arguments[0]);"
            }
        },
        {
            find: 'type:"STREAM_START"',
            replacement: {
                match: /\i\.\i\.dispatch(?=\(\{type:"STREAM_START")/,
                replace: "$self.startStream"
            }
        },
        {
            find: "this.goLiveSourceIdentifier===",
            group: true,
            replacement: [
                {
                    match: /setGoLiveSource\(\i\)\{/,
                    replace: "$&const vcScreenSharePlusKeepAudio=$self.shouldKeepAudio(this,arguments[0]);"
                },
                {
                    match: /this\.setSoundshareSource\(\i,\i\)(?=;let\[\i,\i\])/,
                    replace: "vcScreenSharePlusKeepAudio||$&"
                }
            ]
        },
        {
            find: "MEDIA_ENGINE_SET_GO_LIVE_SOURCE:function",
            replacement: {
                match: /\i\.\i\.getPidFromDesktopSource\((\i)\)/g,
                replace: "$self.getSourcePid($1,$&)"
            }
        }
    ],

    start() {
        autoWatchRunning = true;
        queueAutoWatch();
        if (!settings.store.obsCaptureAcknowledged) settings.store.useObsCapture = false;
        window.addEventListener("pagehide", pauseRetentionOnPageHide);
        void startRetention(following, audioSourceId);
        void Native.getMonitors().then(result => {
            if (result.success) rememberIgnoredMonitors(result.monitors);
        }).catch((error: unknown) => logger.warn("Could not update saved monitor exclusions.", error));
    },

    stop() {
        autoWatchRunning = false;
        seenStreams.clear();
        window.removeEventListener("pagehide", pauseRetentionOnPageHide);
        stopRetention();
        stopFollowing();
    },

    CaptureMenu,

    monitorHoverProps<T extends MonitorMenuProps>(props: T): T {
        const prefix = "vc-screenshare-plus-ignore-";
        if (!props.id?.startsWith(prefix)) return props;
        const id = props.id.slice(prefix.length);
        return { ...props, menuItemProps: {
            ...props.menuItemProps,
            onMouseEnter(event: React.MouseEvent) {
                props.menuItemProps.onMouseEnter?.(event);
                void Native.identifyMonitor(id, true).then(result => {
                    if (!result.success) showToast(result.error);
                }).catch(() => showToast("Could not identify that monitor."));
            },
            onMouseLeave(event: React.MouseEvent) {
                props.menuItemProps.onMouseLeave?.(event);
                void Native.stopIdentification();
            }
        } };
    },

    keepPreview() {
        return settings.plain.keepPreview;
    },

    scaleViewerZoomStep(step: number) {
        return step * (settings.plain.viewerZoomSpeed ?? settings.def.viewerZoomSpeed.default);
    },

    useViewerZoomWheel(wrapperRef: React.RefObject<HTMLDivElement | null>, enabled: boolean, zoom: (event: WheelEvent) => void) {
        useEffect(() => {
            const wrapper = wrapperRef.current;
            if (!enabled || !wrapper) return;

            const tile = wrapper.closest<HTMLElement>("[data-call-tile]") ?? wrapper;
            const onWheel = (event: WheelEvent) => {
                if (event.defaultPrevented || event.deltaY === 0) return;
                event.preventDefault();
                event.stopPropagation();
                zoom(event);
            };
            tile.addEventListener("wheel", onWheel, { passive: false });
            return () => tile.removeEventListener("wheel", onWheel);
        }, [wrapperRef, enabled, zoom]);
    },

    allowSingleCpuCopy(enabled: boolean, context: string, participantType: string) {
        return enabled && (context !== "stream" || participantType !== "streamer");
    },

    selectCodec(codecs: CodecInfo[], capabilities: string, context: string) {
        if (context !== "stream") return codecs;
        const selected = settings.plain.codec;
        const available: { codec: string; encode: boolean; }[] = JSON.parse(capabilities);
        if (!available.some(codec => codec.codec === selected && codec.encode)) return codecs;
        return codecs.map(codec => ({ ...codec, encode: codec.name === selected }));
    },

    overrideBitrate<T extends StreamBitrate>(quality: T, streaming: boolean): T {
        if (!streaming) return quality;
        const maximum = settings.plain.bitrate * 1_000_000;
        if (maximum === 0) return quality;
        return { ...quality,
            bitrateMin: Math.min(quality.bitrateMin, maximum),
            bitrateMax: Math.min(quality.bitrateMax, maximum),
            bitrateTarget: quality.bitrateTarget === undefined ? quality.bitrateTarget : Math.min(quality.bitrateTarget, maximum)
        };
    },

    maximumBitrate(original: number) {
        return settings.plain.bitrate * 1_000_000 || original;
    },

    updateBitrate() {
        MediaEngineStore.getMediaEngine().eachConnection((connection: MediaEngineConnection) => {
            if (connection.context === "stream" && connection.hasDesktopSource() && connection.videoStreamParameters.length > 0)
                connection.updateVideoQuality();
        });
    },

    flux: {
        STREAM_START(event: StreamStartEvent) {
            captureChannelId = event.channelId;
            rememberScreenshare(following, event, audioSourceId);
        },
        STREAM_UPDATE_SETTINGS() {
            rememberScreenshare(following, undefined, audioSourceId);
        },
        VOICE_CHANNEL_SELECT(event: Parameters<typeof voiceChannelSelected>[0]) {
            voiceChannelSelected(event);
            queueAutoWatch();
        },
        VOICE_STATE_UPDATES() {
            queueResume();
            queueAutoWatch();
        },
        RTC_CONNECTION_STATE({ context, state }: { context: string; state: string; }) {
            if (context !== "default") return;
            if (state === "RTC_CONNECTED") {
                queueResume();
                queueAutoWatch();
            }
            else pauseRetention();
        },
        MEDIA_ENGINE_SET_GO_LIVE_SOURCE({ settings: sourceSettings }: SourceEvent) {
            if (sourceSettings !== null && sourceSettings.context !== "stream") return;
            if (sourceSettings === null && ApplicationStreamingStore.getCurrentUserActiveStream()) return;
            if (sourceSettings?.desktopSettings != null)
                rememberScreenshare(following && sourceSettings.desktopSettings.sourceId === sourceId, undefined, audioSourceId);
            else if (sourceSettings === null || sourceSettings.context === "stream") pauseRetention();
            if (!following && compositorSourceId === undefined) return;
            const id = sourceSettings?.desktopSettings?.sourceId;
            if (id === undefined || id.split(":")[0] !== sourceId?.split(":")[0]
                || id.split(":")[1] !== sourceId?.split(":")[1]) {
                stopFollowing();
                return;
            }
            if (!following) return;
            if (intervalId === undefined)
                intervalId = setInterval(followCursor, 50);
            if (startTimeout !== undefined) {
                clearTimeout(startTimeout);
                startTimeout = undefined;
            }
        },
        STREAM_CLOSE({ streamKey, canShowFeedback }: { streamKey: string; canShowFeedback: boolean; }) {
            if (canShowFeedback) stopRetainedStream(streamKey);
        },
        STREAM_STOP({ streamKey }: { streamKey: string; }) {
            pauseRetention(streamKey);
            if (streamKey.endsWith(UserStore.getCurrentUser().id)
                && (captureChannelId === undefined || streamKey.split(":")[2] === captureChannelId)) stopFollowing();
        },
        STREAM_DELETE({ streamKey }: { streamKey: string; }) {
            pauseRetention(streamKey);
            if (streamKey.endsWith(UserStore.getCurrentUser().id)
                && (captureChannelId === undefined || streamKey.split(":")[2] === captureChannelId)) stopFollowing();
            queueResume();
        },
        LOGOUT() {
            seenStreams.clear();
            stopRetention();
            stopFollowing();
        },
        CONNECTION_OPEN() {
            seenStreams.clear();
            queueAutoWatch();
            void startRetention(following, audioSourceId);
        }
    },

    onAutoWatchChange() {
        seenStreams.clear();
        queueAutoWatch();
    },

    onRetainChange(enabled: boolean) {
        changeRetention(enabled, following, audioSourceId);
    },

    onRetainTimeoutChange: updateRetentionTimeout,

    onIgnoredMonitorsChange() {
        if (!following) return;
        generation++;
        void followCursor();
    },

    getSourcePid(id: string, pid: number | null) {
        return id === compositorSourceId && audioSourceId !== undefined ? SoundshareStore.getPidFromDesktopSource(audioSourceId) : pid;
    },

    startStream(event: StreamStartEvent) {
        if (!canResumeInChannel(event.channelId)) return;
        if (event.sourceName === SOURCE_NAME && (!following || event.sourceId !== sourceId
            || displayId === undefined || preparedIgnoredMonitors !== settings.plain.ignoredMonitors)) return;
        return FluxDispatcher.dispatch(event);
    },

    shouldKeepAudio(
        connection: { context: string; goLiveSourceIdentifier: string | null; soundshareId: number | null; },
        source: { desktopDescription?: { id: string; soundshareId: number | null; }; }
    ) {
        return following && connection.context === "stream" && connection.goLiveSourceIdentifier !== null
            && connection.goLiveSourceIdentifier !== videoSwitchSourceId
            && source.desktopDescription?.id === videoSwitchSourceId
            && source.desktopDescription?.soundshareId === connection.soundshareId;
    },

    async addSources(promise: Promise<CaptureSource[]>) {
        const sources = await promise;
        if (!settings.plain.monitorUnderMouse) return sources;
        if (!sources.some((source: CaptureSource) => source.id.startsWith("screen"))) return sources;

        try {
            const result = await Native.getCursorSource(undefined, settings.plain.ignoredMonitors, true);
            if (!result.success || result.sourceId === null) return sources;
            return [{ id: SOURCE_ID, name: SOURCE_NAME, url: result.url }, ...sources];
        } catch (error) {
            logger.warn("Could not add the monitor under your mouse to the screen picker.", error);
        }

        return sources;
    },

    async prepareSource(source: CaptureSource | number | null) {
        stopFollowing();
        if (typeof source !== "object" || source === null) return source;
        captureChannelId = SelectedChannelStore.getVoiceChannelId() ?? undefined;
        const followsCursor = source.id === SOURCE_ID;
        if (!followsCursor && (!settings.plain.useObsCapture || !/^(?:screen|window):/.test(source.id))) return source;
        const currentGeneration = generation;
        const ignoredMonitors = settings.plain.ignoredMonitors;
        const frameRate = Math.min(ApplicationStreamingSettingsStore.getState().fps, 240);
        const captureMethod = settings.store.captureMethod;

        try {
            if (!followsCursor) {
                const ready = await Native.isCaptureReady();
                if (currentGeneration !== generation) return null;
                const closeProgress = ready ? undefined : openPreparationProgress(stopFollowing);
                const prepared = await Native.prepareCompositor(source.id, [], frameRate, captureMethod).finally(() => closeProgress?.());
                if (currentGeneration !== generation) return null;
                if (!prepared.success) { logger.warn(prepared.error); return source; }
                compositorSourceId = prepared.sourceId;
                audioSourceId = source.id;
                sourceId = prepared.sourceId;
                return { ...source, id: prepared.sourceId };
            }
            const result = await Native.getCursorSource(undefined, ignoredMonitors);
            if (currentGeneration !== generation) return null;
            if (ignoredMonitors !== settings.plain.ignoredMonitors) {
                stopCapture("Ignored monitors changed. Start screen sharing again.");
                return null;
            }
            if (!result.success) {
                stopCapture(`ScreenSharePlus could not start. ${result.error}`);
                return null;
            }
            if (result.sourceId === null) return null;

            let sharedSourceId = result.sourceId;
            if (settings.plain.useObsCapture) {
                const ready = await Native.isCaptureReady();
                if (currentGeneration !== generation) return null;
                const closeProgress = ready ? undefined : openPreparationProgress(stopFollowing);
                const prepared = await Native.prepareCompositor(result.displayId, ignoredMonitors, frameRate, captureMethod).finally(() => closeProgress?.());
                if (currentGeneration !== generation) return null;
                if (ignoredMonitors !== settings.plain.ignoredMonitors) {
                    stopCapture("Ignored monitors changed. Start screen sharing again.");
                    return null;
                }
                if (prepared.success) {
                    sharedSourceId = prepared.sourceId;
                    compositorSourceId = sharedSourceId;
                    audioSourceId = result.sourceId;
                } else logger.warn(prepared.error);
            }

            following = true;
            preparedIgnoredMonitors = ignoredMonitors;
            displayId = result.displayId;
            sourceId = sharedSourceId;
            startTimeout = setTimeout(() => {
                if (intervalId === undefined) stopFollowing();
            }, 30_000);
            return { ...source, id: sourceId, name: SOURCE_NAME };
        } catch (error) {
            if (currentGeneration !== generation) return null;
            logger.error("Could not read the monitor under your mouse.", error);
            showToast("ScreenSharePlus could not start. Fully restart Discord and try again.");
            return null;
        }
    }
});
