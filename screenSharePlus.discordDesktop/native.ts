/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "child_process";
import { desktopCapturer, type DesktopCapturerSource, type Display, type IpcMainInvokeEvent, screen } from "electron";

import { isIgnoredList, isIgnoredMonitor, type MonitorIdentity } from "./monitors";
import { type CaptureMonitor, type Compositor, startCompositor } from "./native/compositor";
import { closeIdentification, showIdentification } from "./native/identify";
import { captureDirectory, isCaptureConfigured } from "./native/obsSetup";

let identificationRevision = 0;

export function getCaptureDirectory(_: IpcMainInvokeEvent) {
    return captureDirectory();
}

export function isCaptureReady(_: IpcMainInvokeEvent) {
    return isCaptureConfigured();
}

export function stopIdentification(_: IpcMainInvokeEvent) {
    identificationRevision++;
    closeIdentification();
}

type CursorSourceResult =
    | { success: true; displayId: string; sourceId: null; }
    | { success: true; displayId: string; sourceId: string; url: string; }
    | { success: false; error: string; };

interface MonitorSource {
    id: string;
    displayId: string;
    name: string;
}

export interface Monitor extends MonitorIdentity {
    name: string;
}

export interface PreparationProgress {
    phase: "download" | "configure" | "ready" | "error";
    downloaded: number;
    totalBytes: number;
    completed: number;
    totalSteps: number;
    status: string;
}

let preparationProgress: PreparationProgress = {
    phase: "download", downloaded: 0, totalBytes: 0, completed: 0, totalSteps: 1, status: "Starting screen share preparation."
};

export function getPreparationProgress(_: IpcMainInvokeEvent) {
    return preparationProgress;
}

let sourceCache: Promise<MonitorSource[]> | undefined;
let displayLayout: string | undefined;
let compositor: Compositor | undefined;
let compositorAbort: AbortController | undefined;
let compositorGeneration = 0;

function captureMonitors(ignored: string[]): CaptureMonitor[] {
    const displays = screen.getAllDisplays();
    const identities = displays.map(monitorIdentity);
    return displays.filter((display: Display) => !isIgnoredMonitor(monitorIdentity(display), ignored, identities)).map((display: Display) => {
        const bounds = screen.dipToScreenRect(null, display.bounds);
        return { id: String(display.id), x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    });
}

function closeCompositor() {
    compositorGeneration++;
    compositorAbort?.abort();
    compositorAbort = undefined;
    compositor?.close();
    compositor = undefined;
}

function isDisplayId(value: unknown): value is string {
    return typeof value === "string" && /^-?\d{1,20}$/.test(value);
}

function monitorIdentity(display: Display): MonitorIdentity {
    return { id: String(display.id), label: display.label, x: display.bounds.x, y: display.bounds.y };
}

export async function isScreenHandleAvailable(_: IpcMainInvokeEvent, sourceId: unknown): Promise<boolean> {
    if (process.platform !== "win32" || typeof sourceId !== "string") return false;
    const handle = /^screen-handle:([1-9]\d{0,18})$/.exec(sourceId)?.[1];
    if (!handle) return false;

    const command = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ScreenSharePlusMonitor {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
    [DllImport("user32.dll", ExactSpelling = true)]
    public static extern bool GetMonitorInfoW(IntPtr monitor, ref MonitorInfo info);
}
'@
$info = New-Object ScreenSharePlusMonitor+MonitorInfo
$info.Size = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
if ([ScreenSharePlusMonitor]::GetMonitorInfoW([IntPtr]([long]'${handle}'), [ref]$info)) { exit 0 }
exit 1`;
    const encodedCommand = Buffer.from(command, "utf16le").toString("base64");
    return new Promise(resolve => {
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
            { windowsHide: true, timeout: 5000 }, error => resolve(error === null));
    });
}

export async function prepareCompositor(_: IpcMainInvokeEvent, displayId: unknown, ignored: unknown, frameRate: unknown = 60, captureMethod: unknown = "wgc"): Promise<
    | { success: true; sourceId: string; }
    | { success: false; error: string; }
> {
    const followCursor = isDisplayId(displayId);
    if ((!followCursor && !(typeof displayId === "string" && /^(?:screen|window):\d{1,20}:\d+$/.test(displayId)))
        || !isIgnoredList(ignored))
        return { success: false, error: "Invalid monitor selection." };
    if (typeof frameRate !== "number" || !Number.isInteger(frameRate) || frameRate < 1 || frameRate > 240)
        return { success: false, error: "Invalid capture frame rate." };
    if (captureMethod !== "obs" && captureMethod !== "wgc" && captureMethod !== "dxgi")
        return { success: false, error: "Invalid capture method." };
    if (process.platform !== "win32" || process.arch !== "x64")
        return { success: false, error: "Prepared transitions are not available on this platform." };
    closeCompositor();
    const generation = compositorGeneration;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    compositorAbort = controller;
    try {
        let monitors = captureMonitors(ignored);
        let initialId = String(displayId);
        let windowHandle: string | undefined;
        if (!followCursor) {
            const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 0, height: 0 } });
            const source = sources.find((source: DesktopCapturerSource) => source.id === displayId);
            if (!source) return { success: false, error: "That capture source is no longer available." };
            if (source.id.startsWith("window:")) {
                windowHandle = source.id.split(":")[1];
                initialId = "window";
                monitors = [];
            } else {
                initialId = source.display_id;
                monitors = captureMonitors([]).filter((monitor: CaptureMonitor) => monitor.id === initialId);
            }
        }
        if (windowHandle === undefined && !monitors.some((monitor: CaptureMonitor) => monitor.id === initialId))
            return { success: false, error: "The selected monitor is ignored or unavailable." };
        preparationProgress = { phase: "download", downloaded: 0, totalBytes: 0, completed: 0, totalSteps: monitors.length + 9, status: "Starting screen share preparation." };
        const prepared = await startCompositor(monitors, initialId, controller.signal, (update: Partial<PreparationProgress>) => {
            if (generation === compositorGeneration) preparationProgress = { ...preparationProgress, ...update };
        }, windowHandle, frameRate, captureMethod);
        if (generation !== compositorGeneration) {
            prepared.close();
            return { success: false, error: "Screen share preparation was cancelled." };
        }
        compositor = prepared;
        preparationProgress = { ...preparationProgress, phase: "ready", completed: preparationProgress.totalSteps, status: "Ready to share." };
        return { success: true, sourceId: prepared.sourceId };
    } catch {
        if (generation === compositorGeneration) {
            preparationProgress = { ...preparationProgress, phase: "error", status: "Capture setup failed. Native monitor switching is still available." };
            closeCompositor();
        }
        return { success: false, error: "Could not prepare smooth transitions. Native monitor switching is still available." };
    } finally {
        clearTimeout(timeout);
    }
}

export async function setCompositorMonitor(_: IpcMainInvokeEvent, displayId: unknown, ignored: unknown) {
    if (!isDisplayId(displayId) || !isIgnoredList(ignored))
        return { success: false, error: "Invalid monitor selection." };
    if (!compositor) return { success: false, error: "The prepared screen share is not available." };
    try {
        const monitors = captureMonitors(ignored);
        if (!monitors.some((monitor: CaptureMonitor) => monitor.id === displayId))
            return { success: false, error: "The selected monitor is ignored or unavailable." };
        await compositor.setMonitor(displayId, monitors);
        return { success: true };
    } catch {
        return { success: false, error: "Could not update the prepared screen share." };
    }
}

export function stopCompositor(_: IpcMainInvokeEvent) {
    stopIdentification(_);
    closeCompositor();
    return { success: true };
}

// Discord's Windows capturer reads Electron's "screen:N:0" ids with a different monitor index,
// so the wrong monitor gets shared. Its own picker uses "screen-handle:<HMONITOR>" ids instead.
function getMonitorHandles(): Promise<Map<string, string>> {
    const command = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ScreenSharePlusMonitors {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }
    public delegate bool MonitorEnum(IntPtr monitor, IntPtr hdc, ref Rect rect, IntPtr data);
    [DllImport("user32.dll")]
    public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnum callback, IntPtr data);
    [DllImport("user32.dll")]
    public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    public static string List() {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        var lines = new List<string>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr monitor, IntPtr hdc, ref Rect rect, IntPtr data) => {
            lines.Add(monitor.ToInt64() + ":" + rect.Left + ":" + rect.Top);
            return true;
        }, IntPtr.Zero);
        return string.Join(",", lines);
    }
}
'@
[ScreenSharePlusMonitors]::List()`;
    const encodedCommand = Buffer.from(command, "utf16le").toString("base64");
    return new Promise(resolve => {
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
            { windowsHide: true, timeout: 10000 }, (error, stdout) => {
                const handles = new Map<string, string>();
                if (error === null) for (const entry of stdout.trim().split(",")) {
                    const match = /^([1-9]\d{0,18}):(-?\d+):(-?\d+)$/.exec(entry);
                    if (match) handles.set(`${match[2]}:${match[3]}`, match[1]);
                }
                resolve(handles);
            });
    });
}

function getCaptureSources() {
    const displays = screen.getAllDisplays();
    const layout = displays.map((display: Display) => [
        display.id, display.bounds.x, display.bounds.y, display.bounds.width, display.bounds.height, display.scaleFactor, display.rotation
    ].join(":")).join(",");

    if (sourceCache === undefined || displayLayout !== layout) {
        displayLayout = layout;
        const handles = process.platform === "win32" ? getMonitorHandles() : Promise.resolve(new Map<string, string>());
        sourceCache = Promise.all([
            desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }),
            handles
        ]).then(([sources, handles]) => sources.map((source: DesktopCapturerSource) => {
            const display = displays.find((display: Display) => String(display.id) === source.display_id);
            const bounds = display && handles.size > 0 ? screen.dipToScreenRect(null, display.bounds) : undefined;
            const handle = bounds && handles.get(`${bounds.x}:${bounds.y}`);
            return {
                id: handle ? `screen-handle:${handle}` : source.id,
                displayId: source.display_id,
                name: source.name
            };
        }));
    }

    return sourceCache;
}

export async function getMonitors(_: IpcMainInvokeEvent): Promise<
    | { success: true; monitors: Monitor[]; }
    | { success: false; error: string; }
> {
    try {
        const sources = await getCaptureSources();
        const displays = screen.getAllDisplays();
        return {
            success: true,
            monitors: sources.flatMap((source: MonitorSource) => {
                const display = displays.find(display => String(display.id) === source.displayId);
                return display ? [{
                    ...monitorIdentity(display),
                    name: display.label ? `${source.name} (${display.label})` : source.name
                }] : [];
            })
        };
    } catch {
        sourceCache = undefined;
        return { success: false, error: "Could not read your monitors. Check screen recording permissions." };
    }
}

export async function identifyMonitor(event: IpcMainInvokeEvent, displayId: unknown, hovered: unknown = false): Promise<
    | { success: true; }
    | { success: false; error: string; }
> {
    if (!isDisplayId(displayId) || typeof hovered !== "boolean") return { success: false, error: "Invalid monitor selection." };
    const revision = ++identificationRevision;
    try {
        const result = await getMonitors(event);
        if (revision !== identificationRevision) return { success: true };
        if (!result.success) return result;
        const monitor = result.monitors.find((monitor: Monitor) => monitor.id === displayId);
        const display = screen.getAllDisplays().find((display: Display) => String(display.id) === displayId);
        if (!monitor || !display) return { success: false, error: "That monitor is no longer available." };
        await showIdentification(display, monitor.name, hovered);
        return { success: true };
    } catch {
        return { success: false, error: "Could not identify that monitor." };
    }
}

export async function getCursorSource(
    _: IpcMainInvokeEvent,
    previousDisplayId?: unknown,
    ignoredDisplayIds: unknown = [],
    includePreview: unknown = false
): Promise<CursorSourceResult> {
    if (previousDisplayId !== undefined && !isDisplayId(previousDisplayId))
        return { success: false, error: "Invalid monitor identifier." };

    if (!isIgnoredList(ignoredDisplayIds))
        return { success: false, error: "Invalid ignored monitor list." };

    if (typeof includePreview !== "boolean")
        return { success: false, error: "Invalid monitor preview option." };

    if (process.platform === "linux" && (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY))
        return { success: false, error: "Following the mouse is not supported on Wayland." };

    try {
        let display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        const displays = screen.getAllDisplays();
        const identities = displays.map(monitorIdentity);
        if (isIgnoredMonitor(monitorIdentity(display), ignoredDisplayIds, identities)) {
            const allowed = displays.filter((display: Display) => !isIgnoredMonitor(monitorIdentity(display), ignoredDisplayIds, identities));
            const fallback = allowed.find((display: Display) => String(display.id) === previousDisplayId) ?? allowed[0];
            if (!fallback)
                return { success: false, error: "Every monitor is ignored. Allow at least one monitor before sharing." };
            display = fallback;
        }

        const displayId = String(display.id);
        if (displayId === previousDisplayId)
            return { success: true, displayId, sourceId: null };

        const sources = await getCaptureSources();
        const source = sources.find((source: MonitorSource) => source.displayId === displayId);
        if (!source)
            return { success: false, error: "Could not find the monitor under your mouse. Check screen recording permissions." };

        let url = "";
        if (includePreview) {
            const previews = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 447, height: 251 } });
            const preview = previews.find((source: DesktopCapturerSource) => source.display_id === displayId);
            if (preview) url = preview.thumbnail.toDataURL();
        }

        return { success: true, displayId, sourceId: source.id, url };
    } catch {
        sourceCache = undefined;
        return { success: false, error: "Could not read your monitors. Check screen recording permissions." };
    }
}
