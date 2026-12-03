let capturedRequests = {};
let pollingTimers = {};
let autoPopupCount = {};
let extensionEnabled = false;
let downloadProgress = {};
const pendingTabs = new Set();
const attachedTabs = new Set();

const MAX_CONCURRENT_DOWNLOADS = 3;

const STORAGE_KEY_REQUESTS = 'capturedRequests';
const STORAGE_KEY_PROGRESS = 'downloadProgress';

function countActiveDownloads() {
    let count = 0;
    for (const rid in downloadProgress) {
        const st = downloadProgress[rid] && downloadProgress[rid].status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            count++;
        }
    }
    return count;
}

function persistState() {
    try {
        chrome.storage.local.set({
            [STORAGE_KEY_REQUESTS]: capturedRequests,
            [STORAGE_KEY_PROGRESS]: downloadProgress
        });
    } catch (e) {}
}

function loadPersistedState(callback) {
    chrome.storage.local.get([STORAGE_KEY_REQUESTS, STORAGE_KEY_PROGRESS], (result) => {
        if (result[STORAGE_KEY_REQUESTS]) {
            capturedRequests = result[STORAGE_KEY_REQUESTS];
            for (const req of Object.values(capturedRequests)) {
                if (!req?.responseBody || Array.isArray(req.renditions)) continue;
                const video = parseVideoResponse(req.responseBody);
                if (video?.lastItagUrl === req.lastItagUrl) req.renditions = video.renditions;
            }
        }
        if (result[STORAGE_KEY_PROGRESS]) {
            const now = Date.now();
            Object.keys(result[STORAGE_KEY_PROGRESS]).forEach(rid => {
                const p = result[STORAGE_KEY_PROGRESS][rid];
                if (p && (p.status === 'starting' || p.status === 'downloading' || p.status === 'paused')) {
                    if (p.lastUpdated && (now - p.lastUpdated) < 24 * 60 * 60 * 1000) {
                        p.status = 'interrupted';
                        p.error = 'Service worker restarted during download. Click Retry to restart.';
                    }
                }
                downloadProgress[rid] = p;
            });
        }

        dedupePersistedRequests();

        if (callback) callback();
    });
}

function dedupePersistedRequests() {
    const seen = {};
    const toDelete = [];
    for (const rid in capturedRequests) {
        const req = capturedRequests[rid];
        if (!req.videoTitle || !req.lastItagUrl) continue;
        const key = req.videoTitle + '||' + req.lastItagUrl;
        if (seen[key]) {
            const keepRid = seen[key];
            const keepProgress = downloadProgress[keepRid];
            const dropProgress = downloadProgress[rid];
            const keepActive = keepProgress && (
                keepProgress.status === 'starting' ||
                keepProgress.status === 'downloading' ||
                keepProgress.status === 'paused' ||
                keepProgress.status === 'completed'
            );
            if (keepActive) {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            } else if (dropProgress && !keepProgress) {
                downloadProgress[keepRid] = dropProgress;
                delete downloadProgress[rid];
                toDelete.push(rid);
            } else {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            }
        } else {
            seen[key] = rid;
        }
    }
    toDelete.forEach(rid => delete capturedRequests[rid]);
    if (toDelete.length > 0) {
        persistState();
    }
}

chrome.storage.local.get(['extensionEnabled'], (result) => {
    extensionEnabled = result.extensionEnabled || false;
    loadPersistedState();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "setEnabled") {
        extensionEnabled = message.enabled;
        chrome.storage.local.set({ extensionEnabled: extensionEnabled });

        if (message.enabled) {
            chrome.tabs.get(message.tabId, (tab) => {
                if (chrome.runtime.lastError || !tab) {
                    sendResponse({ success: false });
                    return;
                }
                if (tab.url && tab.url.includes("drive.google.com")) {
                    startAutoCaptureForTab(message.tabId);
                    pendingTabs.add(message.tabId);
                    sendResponse({ success: true, isDriveTab: true });
                } else {
                    sendResponse({ success: true, isDriveTab: false });
                }
            });
            return true;
        } else {
            autoPopupCount = {};
            pendingTabs.clear();
            Object.keys(pollingTimers).forEach(tabId => {
                cleanupTabDebugger(Number(tabId));
            });
            sendResponse({ success: true });
        }
        return true;
    }

    if (message.type === "getRequests") {
        sendResponse({ requests: capturedRequests });
        return;
    }

    if (message.type === "getProgress") {
        sendResponse({ progress: downloadProgress });
        return;
    }

    if (message.type === "startDownload") {
        const requestId = message.requestId;
        const req = capturedRequests[requestId];
        if (!req || !req.lastItagUrl) {
            sendResponse({ success: false, error: 'No URL captured for this request.' });
            return;
        }

        const preferredQuality = message.quality;
        const defaultRendition = { url: req.lastItagUrl, quality: req.quality || '' };
        const rendition = preferredQuality === undefined || preferredQuality === defaultRendition.quality
            ? defaultRendition
            : req.renditions?.find?.(option => option.quality === preferredQuality);
        if (!rendition) {
            sendResponse({ success: false, error: 'This quality is no longer available. Reload the Drive tab to detect available qualities.' });
            return;
        }

        const existing = downloadProgress[requestId];
        if (existing && (existing.status === 'starting' || existing.status === 'downloading' || existing.status === 'paused')) {
            sendResponse({ success: false, error: 'Download already in progress.' });
            return;
        }

        const activeCount = countActiveDownloads();
        if (activeCount >= MAX_CONCURRENT_DOWNLOADS) {
            sendResponse({
                success: false,
                error: 'Maximum ' + MAX_CONCURRENT_DOWNLOADS + ' concurrent downloads. Please wait for one to finish.',
                limitReached: true
            });
            return;
        }

        downloadProgress[requestId] = {
            status: 'starting',
            completed: 0,
            total: 0,
            percent: 0,
            error: null,
            title: req.videoTitle,
            quality: rendition.quality,
            lastUpdated: Date.now()
        };
        persistState();

        chrome.scripting.executeScript({
            target: { tabId: req.tabId },
            func: chunkedDownloadFn,
            args: [rendition.url, req.videoTitle, requestId]
        }).catch(err => {
            const p = downloadProgress[requestId] || {};
            p.status = 'error';
            p.error = (err && err.message) ? err.message : String(err);
            p.lastUpdated = Date.now();
            downloadProgress[requestId] = p;
            persistState();
        });

        sendResponse({ success: true });
        return;
    }

    if (message.type === 'pauseDownload' ||
        message.type === 'resumeDownload' ||
        message.type === 'cancelDownload') {

        const rid = message.requestId;
        const req = capturedRequests[rid];

        if (downloadProgress[rid]) {
            if (message.type === 'pauseDownload') {
                downloadProgress[rid].status = 'paused';
            } else if (message.type === 'resumeDownload') {
                downloadProgress[rid].status = 'downloading';
            } else if (message.type === 'cancelDownload') {
                downloadProgress[rid].status = 'cancelled';
            }
            downloadProgress[rid].lastUpdated = Date.now();
            persistState();
        }

        if (req && req.tabId) {
            try {
                chrome.tabs.sendMessage(req.tabId, {
                    type: message.type,
                    requestId: rid
                }, () => { void chrome.runtime.lastError; });
            } catch (e) {}
        }
        sendResponse({ success: true });
        return;
    }

    if (message.type === "clearHistory") {
        const activeRequestIds = new Set();
        Object.keys(downloadProgress).forEach(rid => {
            const st = downloadProgress[rid] && downloadProgress[rid].status;
            if (st === 'starting' || st === 'downloading' || st === 'paused') {
                activeRequestIds.add(rid);
            } else {
                delete downloadProgress[rid];
            }
        });

        Object.keys(capturedRequests).forEach(rid => {
            if (!activeRequestIds.has(rid)) {
                delete capturedRequests[rid];
            }
        });

        persistState();
        sendResponse({ success: true });
        return;
    }

    if (message.type === "downloadProgressUpdate") {
        const rid = message.requestId;
        if (!downloadProgress[rid]) {
            downloadProgress[rid] = { status: 'starting', completed: 0, total: 0, percent: 0, error: null };
        }
        if (message.status)  downloadProgress[rid].status    = message.status;
        if (typeof message.completed === 'number') downloadProgress[rid].completed = message.completed;
        if (typeof message.total     === 'number') downloadProgress[rid].total     = message.total;
        if (typeof message.percent   === 'number') downloadProgress[rid].percent   = message.percent;
        if (message.error !== undefined)            downloadProgress[rid].error     = message.error;
        if (message.transfer) downloadProgress[rid].transfer = message.transfer;
        downloadProgress[rid].lastUpdated = Date.now();
        persistState();
        return;
    }

    if (message.type === "showPopup") {
        safeOpenPopup();
        return;
    }
});

function safeOpenPopup() {
    try {
        const result = chrome.action.openPopup();
        if (result && typeof result.then === 'function') {
            result.catch(() => {});
        } else if (typeof result === 'undefined') {
            try {
                chrome.action.openPopup(() => {
                    void chrome.runtime.lastError;
                });
            } catch (e) {}
        }
    } catch (e) {}
}

function cleanupTabDebugger(tabId) {
    if (pollingTimers[tabId]) {
        clearInterval(pollingTimers[tabId]);
        delete pollingTimers[tabId];
    }
    const debuggee = { tabId: tabId };
    chrome.debugger.detach(debuggee, () => {
        if (chrome.runtime.lastError) return;
    });
    pendingTabs.delete(tabId);
    attachedTabs.delete(tabId);
}

function cleanupTabResources(tabId) {
    cleanupTabDebugger(tabId);
    const closedTabRequestIds = new Set();
    Object.keys(capturedRequests).forEach(requestId => {
        if (capturedRequests[requestId].tabId === tabId) {
            closedTabRequestIds.add(requestId);
            delete capturedRequests[requestId];
        }
    });
    Object.keys(downloadProgress).forEach(rid => {
        if (!closedTabRequestIds.has(rid)) return;
        const p = downloadProgress[rid];
        const st = p && p.status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            p.status = 'interrupted';
            p.error = 'Tab was closed during download. Click Retry to restart.';
            p.lastUpdated = Date.now();
        }
    });
    delete autoPopupCount[tabId];
    persistState();
}

function startAutoCaptureForTab(tabId) {
    cleanupTabDebugger(tabId);

    const debuggee = { tabId: tabId };
    chrome.debugger.attach(debuggee, "1.3", () => {
        if (chrome.runtime.lastError) return;
        attachedTabs.add(tabId);

        chrome.debugger.sendCommand(debuggee, "Network.enable", {}, () => {
            pollingTimers[tabId] = setInterval(() => {
                if (!attachedTabs.has(tabId)) return;

                let validRequests = [];
                for (const requestId in capturedRequests) {
                    const req = capturedRequests[requestId];
                    if (req.tabId === tabId && req.lastItagUrl && req.videoTitle) {
                        validRequests.push(req);
                    }
                }

                let currentCount = validRequests.length;
                if (!autoPopupCount[tabId]) autoPopupCount[tabId] = 0;

                if (currentCount > autoPopupCount[tabId]) {
                    autoPopupCount[tabId] = currentCount;
                    safeOpenPopup();
                }
            }, 1000);
        });
    });
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url && tab.url.startsWith("https://drive.google.com/")) {
        if (extensionEnabled || pendingTabs.has(tabId)) {
            if (!pollingTimers[tabId]) {
                startAutoCaptureForTab(tabId);
            }
            pendingTabs.delete(tabId);
        }
    } else if (changeInfo.url && !changeInfo.url.startsWith("https://drive.google.com/")) {
        if (pollingTimers[tabId]) {
            cleanupTabDebugger(tabId);
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTabResources(tabId);
});

function findDuplicateRequest(videoTitle, lastItagUrl, excludeRequestId) {
    if (!videoTitle || !lastItagUrl) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle && req.lastItagUrl === lastItagUrl) {
            return rid;
        }
    }
    return null;
}

function findDuplicateByTitle(videoTitle, excludeRequestId) {
    if (!videoTitle) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle) {
            return rid;
        }
    }
    return null;
}

function parseVideoResponse(body) {
    let data;
    try {
        data = JSON.parse(body);
    } catch (e) {
        return null;
    }

    const videoTitle = data?.mediaMetadata?.title;
    const transcodes = data?.mediaStreamingData?.formatStreamingData?.progressiveTranscodes;
    if (!videoTitle || !Array.isArray(transcodes)) return null;

    const renditions = new Map();
    let last;
    for (const transcode of transcodes) {
        if (typeof transcode?.url !== 'string' || !transcode.url) continue;
        const meta = transcode.transcodeMetadata || {};
        const mimeType = typeof meta.mimeType === 'string' ? meta.mimeType.toLowerCase().split(';')[0].trim() : '';
        const resolution = Number(meta.height || meta.width);
        let quality = '';
        if (mimeType.startsWith('audio/')) {
            quality = 'AUDIO';
        } else if (Number.isSafeInteger(resolution) && resolution > 0) {
            quality = resolution + 'p';
            if (!mimeType || mimeType === 'video/mp4' || mimeType === 'application/mp4') {
                renditions.set(quality, { quality, url: transcode.url });
            }
        }
        last = { url: transcode.url, quality, bitrate: meta.maxContainerBitrate || null };
    }
    if (!last) return null;

    renditions.set(last.quality, { quality: last.quality, url: last.url });
    return {
        videoTitle,
        lastItagUrl: last.url,
        quality: last.quality,
        bitrate: last.bitrate,
        renditions: Array.from(renditions.values()).sort((a, b) =>
            (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0))
    };
}

chrome.debugger.onEvent.addListener((debuggeeId, method, params) => {
    const tabId = debuggeeId.tabId;
    if (!extensionEnabled && !pendingTabs.has(tabId)) return;
    if (!attachedTabs.has(tabId)) return;

    if (method === "Network.requestWillBeSent") {
        if (params.request.url.startsWith("https://workspacevideo-pa.clients6.google.com")) {
            const requestId = params.requestId;
            capturedRequests[requestId] = {
                url: params.request.url,
                method: params.request.method,
                timestamp: params.timestamp,
                tabId: tabId,
                capturedAt: Date.now()
            };
            persistState();
        }
    } else if (method === "Network.responseReceived") {
        const requestId = params.requestId;
        if (capturedRequests[requestId]) {
            chrome.debugger.sendCommand(
                { tabId: tabId },
                "Network.getResponseBody",
                { requestId: requestId },
                (result) => {
                    const request = capturedRequests[requestId];
                    if (chrome.runtime.lastError || !result?.body || request?.tabId !== tabId) return;
                    request.responseBody = result.body;
                    request.base64Encoded = result.base64Encoded;
                    const video = parseVideoResponse(result.body);

                    if (video) {
                        const { videoTitle: newTitle, lastItagUrl: newUrl } = video;
                        const dupId = findDuplicateRequest(newTitle, newUrl, requestId);
                        if (dupId) {
                            Object.assign(capturedRequests[dupId], video);
                            delete capturedRequests[requestId];
                            if (downloadProgress[requestId]) {
                                if (!downloadProgress[dupId]) {
                                    downloadProgress[dupId] = downloadProgress[requestId];
                                    downloadProgress[dupId].title = newTitle;
                                } else {
                                    const existingStatus = downloadProgress[dupId].status;
                                    const incomingStatus = downloadProgress[requestId].status;
                                    if (existingStatus === 'completed' && incomingStatus !== 'completed') {
                                    } else if (existingStatus !== 'starting' && existingStatus !== 'downloading' && existingStatus !== 'paused') {
                                        downloadProgress[dupId] = Object.assign(
                                            {},
                                            downloadProgress[dupId],
                                            downloadProgress[requestId],
                                            { title: newTitle }
                                        );
                                    }
                                }
                                delete downloadProgress[requestId];
                            }
                            persistState();
                            return;
                        }

                        const dupTitleId = findDuplicateByTitle(newTitle, requestId);
                        if (dupTitleId) {
                            const existingProgress = downloadProgress[dupTitleId];
                            const keepDupProgress = existingProgress && (
                                existingProgress.status === 'starting' ||
                                existingProgress.status === 'downloading' ||
                                existingProgress.status === 'paused' ||
                                existingProgress.status === 'completed'
                            );

                            if (keepDupProgress) {
                                Object.assign(capturedRequests[dupTitleId], video);
                                delete capturedRequests[requestId];
                                persistState();
                                return;
                            }

                            delete capturedRequests[dupTitleId];
                            if (downloadProgress[dupTitleId] && !downloadProgress[requestId]) {
                                downloadProgress[requestId] = downloadProgress[dupTitleId];
                                downloadProgress[requestId].title = newTitle;
                                delete downloadProgress[dupTitleId];
                            } else if (downloadProgress[dupTitleId]) {
                                delete downloadProgress[dupTitleId];
                            }
                        }
                        Object.assign(request, video);
                    }

                    persistState();
                }
            );
        }
    }
});

function chunkedDownloadFn(url, videoTitle, requestId) {
    const CHUNK_SIZE = 2 * 1024 * 1024;
    const MAX_CONCURRENT_RANGES = 24;
    const IN_FLIGHT_BYTES = 16 * 1024 * 1024;
    const MAX_RETRIES = 4;
    const MIN_RELIABLE_SIZE = 256 * 1024;
    const STREAMING_MAX_RETRIES = 3;

    let isPaused    = false;
    let isCancelled = false;
    let messageListener = null;

    const abortController = new AbortController();
    const signal = abortController.signal;
    const rangeController = new AbortController();
    const rangeSignal = rangeController.signal;

    const sanitizeTitle = (raw) => {
        let t = (raw || 'video')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .replace(/^[\s.]+|[\s.]+$/g, '')
            .replace(/\.mp4$/i, '');
        if (t.length > 200) t = t.substring(0, 200);
        return t + '.mp4';
    };

    const safeTitle = sanitizeTitle(videoTitle);
    const transfer = { mode: 'probe' };

    const report = (status, completedBytes, totalBytes, percent, error) => {
        try {
            chrome.runtime.sendMessage({
                type: 'downloadProgressUpdate',
                requestId: requestId,
                status: status,
                completed: completedBytes,
                total: totalBytes,
                percent: percent,
                error: error,
                transfer: transfer
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
    };

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const waitIfPaused = async (activeSignal = signal) => {
        while (isPaused && !activeSignal.aborted) {
            await sleep(100);
        }
    };

    messageListener = (msg) => {
        if (!msg || msg.requestId !== requestId) return;
        if (msg.type === 'pauseDownload') {
            isPaused = true;
        } else if (msg.type === 'resumeDownload') {
            isPaused = false;
        } else if (msg.type === 'cancelDownload') {
            isCancelled = true;
            isPaused = false;
            abortController.abort();
            rangeController.abort();
        }
    };
    try {
        chrome.runtime.onMessage.addListener(messageListener);
    } catch (e) {}

    const beforeUnloadHandler = (event) => {
        event.preventDefault();
        event.returnValue = 'A video download is still in progress. Are you sure you want to leave?';
        try {
            chrome.runtime.sendMessage({
                type: 'showPopup',
                requestId: requestId
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
        return 'A video download is still in progress. Are you sure you want to leave?';
    };
    try {
        window.addEventListener('beforeunload', beforeUnloadHandler);
    } catch (e) {}

    const cleanup = () => {
        try {
            chrome.runtime.onMessage.removeListener(messageListener);
        } catch (e) {}
        try {
            window.removeEventListener('beforeunload', beforeUnloadHandler);
        } catch (e) {}
    };

    const triggerDownload = (blob) => {
        const downloadURL = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadURL;
        a.download = safeTitle;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(downloadURL); } catch (e) {} }, 60000);
    };

    const isUrlExpired = (response) => {
        if (!response) return false;
        if (response.status === 403) return true;
        if (response.status === 410) return true;
        return false;
    };

    const isAbortError = (e) => {
        if (!e) return false;
        if (e.name === 'AbortError') return true;
        if (e.name === 'TimeoutError') return false;
        const msg = (e.message || '').toLowerCase();
        return msg.includes('abort') || msg.includes('signal is aborted');
    };

    (async () => {
        try {
            report('starting', 0, 0, 0, null);

            let probe;
            let totalSize;
            let firstSize;
            let streamResponse;

            try {
                probe = await fetch(url, {
                    credentials: 'include',
                    headers: { Range: 'bytes=0-' + (CHUNK_SIZE - 1) },
                    signal: rangeSignal
                });

                const contentRange = probe.headers.get('Content-Range');
                transfer.probeStatus = probe.status;
                transfer.hasContentRange = Boolean(contentRange);
                if (probe.status === 200 && !contentRange) {
                    streamResponse = probe;
                } else if (probe.status === 206 && contentRange) {
                    const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(contentRange);
                    if (range) {
                        const size = Number(range[1]) + 1;
                        totalSize = Number(range[2]);
                        if (Number.isSafeInteger(totalSize) && size <= Math.min(CHUNK_SIZE, totalSize)) {
                            if (size === totalSize) {
                                streamResponse = probe;
                            } else if (size >= MIN_RELIABLE_SIZE) {
                                firstSize = size;
                            }
                        }
                    }
                } else if (probe.status === 206) {
                    // CORS can hide Content-Range while exposing the full response's Content-Length.
                    report(isPaused ? 'paused' : 'starting', 0, 0, 0, null);
                    streamResponse = await fetch(url, { credentials: 'include', signal: signal });
                    const size = Number(probe.headers.get('Content-Length') ?? CHUNK_SIZE);
                    const fullSize = Number(streamResponse.headers.get('Content-Length'));
                    const rangeType = (probe.headers.get('Content-Type') || '').toLowerCase();
                    if (streamResponse.status === 200 && !streamResponse.headers.has('Content-Range') &&
                        !rangeType.startsWith('multipart/') && Number.isSafeInteger(fullSize) &&
                        Number.isSafeInteger(size) && size >= MIN_RELIABLE_SIZE && size <= CHUNK_SIZE && size < fullSize) {
                        totalSize = fullSize;
                        firstSize = size;
                    }
                }
            } catch (probeErr) {}

            if (!firstSize && probe && streamResponse !== probe) {
                await probe.body?.cancel().catch(() => {});
            }

            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            if (isUrlExpired(probe)) {
                report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                cleanup();
                return;
            }

            if (firstSize) {
                const canFallback = Boolean(streamResponse);
                if (streamResponse) {
                    await streamResponse.body?.cancel().catch(() => {});
                    streamResponse = null;
                }
                transfer.mode = 'ranges';
                transfer.chunkSize = firstSize;
                if (await chunkedDownload(totalSize, firstSize, probe, canFallback)) return;
                transfer.rangeFallback = true;
            }
            transfer.mode = 'stream';
            report(isPaused ? 'paused' : 'starting', 0, 0, 0, null);
            await streamingDownload(streamResponse);
        } catch (err) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, err && err.message ? err.message : String(err));
            }
            cleanup();
        }
    })();

    async function streamingDownload(initialResponse) {
        let lastErr = null;

        for (let attempt = 1; attempt <= STREAMING_MAX_RETRIES; attempt++) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            let response = initialResponse;
            initialResponse = null;
            try {
                if (!response) {
                    response = await fetch(url, {
                        credentials: 'include',
                        signal: signal
                    });
                }
            } catch (e) {
                lastErr = e;
                if (isCancelled) {
                    report('cancelled', 0, 0, 0, null);
                    cleanup();
                    return;
                }
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            if (isUrlExpired(response)) {
                report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                cleanup();
                return;
            }

            transfer.streamStatus = response.status;
            if (!response.ok && response.status !== 206) {
                lastErr = new Error('HTTP ' + response.status);
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            const partial = response.status === 206;
            const range = partial && /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '');
            const contentLength = range ? Number(range[2]) : parseInt(response.headers.get('Content-Length') || '0', 10);
            if (partial && (!range || !Number.isSafeInteger(contentLength) || Number(range[1]) + 1 !== contentLength)) {
                await response.body?.cancel();
                lastErr = new Error('Server returned an incomplete video in a streaming request.');
                continue;
            }
            const reader = response.body ? response.body.getReader() : null;
            const chunks = [];
            let received = 0;
            let lastReportTime = 0;
            report(isPaused ? 'paused' : 'downloading', 0, contentLength, 0, null);

            if (!reader) {
                try {
                    const blob = await response.blob();
                    if (partial && blob.size !== contentLength) throw new Error('Incomplete video response.');
                    triggerDownload(blob);
                    report('completed', blob.size, blob.size, 100, null);
                } catch (e) {
                    report('error', 0, 0, 0, e && e.message ? e.message : String(e));
                }
                cleanup();
                return;
            }

            try {
                while (true) {
                    if (isCancelled) {
                        try { reader.cancel(); } catch (e) {}
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    if (isPaused) {
                        report('paused', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                        await waitIfPaused();
                        if (isCancelled) {
                            try { reader.cancel(); } catch (e) {}
                            report('cancelled', received, contentLength, 0, null);
                            cleanup();
                            return;
                        }
                        report('downloading', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                    }

                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    received += value.byteLength;

                    const now = Date.now();
                    if (!isPaused && now - lastReportTime >= 250) {
                        lastReportTime = now;
                        const percent = contentLength > 0
                            ? Math.min(100, Math.round((received / contentLength) * 100))
                            : 0;
                        report('downloading', received, contentLength, percent, null);
                    }
                }

                if (isPaused) await waitIfPaused();
                if (isCancelled) {
                    report('cancelled', received, contentLength, 0, null);
                    cleanup();
                    return;
                }
                if (partial && received !== contentLength) throw new Error('Incomplete video response.');
                const blob = new Blob(chunks, { type: 'video/mp4' });
                triggerDownload(blob);
                report('completed', blob.size, blob.size, 100, null);
                cleanup();
                return;
            } catch (e) {
                if (isCancelled) {
                    report('cancelled', received, contentLength, 0, null);
                    cleanup();
                    return;
                }
                if (isPaused) {
                    await waitIfPaused();
                    if (isCancelled) {
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    report('downloading', received, contentLength,
                           contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                    continue;
                }
                if (isAbortError(e) && !isCancelled) {
                    continue;
                }
                lastErr = e;
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                report('error', received, contentLength, 0,
                       e && e.message ? e.message : String(e));
                cleanup();
                return;
            }
        }

        if (lastErr) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, lastErr && lastErr.message ? lastErr.message : String(lastErr));
            }
        }
        cleanup();
    }

    async function chunkedDownload(totalSize, chunkSize, firstResponse, canFallback) {
        const chunks = new Array(Math.ceil(totalSize / chunkSize));
        let nextIndex = 1;
        let bytesDownloaded = 0;
        let lastReportTime = 0;
        let urlExpired = false;
        let firstRangeFailed = false;
        const percent = () => Math.min(100, Math.round((bytesDownloaded / totalSize) * 100));
        report(isPaused ? 'paused' : 'downloading', bytesDownloaded, totalSize, percent(), null);

        function storeChunk(index, data) {
            if (rangeSignal.aborted) return;
            chunks[index] = data;
            bytesDownloaded += data.byteLength;
            const now = Date.now();
            if (!isPaused && now - lastReportTime >= 250) {
                lastReportTime = now;
                report('downloading', bytesDownloaded, totalSize, percent(), null);
            }
        }

        async function readFirstChunk() {
            try {
                const data = await firstResponse.arrayBuffer();
                if (data.byteLength !== chunkSize) throw new Error('First range has an unexpected size.');
                storeChunk(0, data);
            } catch (err) {
                firstRangeFailed = true;
                throw err;
            }
        }

        async function worker() {
            while (!rangeSignal.aborted) {
                if (isPaused) await waitIfPaused(rangeSignal);
                if (rangeSignal.aborted) return;

                const index = nextIndex++;
                if (index >= chunks.length) return;

                const start = index * chunkSize;
                const end = Math.min(start + chunkSize - 1, totalSize - 1);
                const expectedRange = 'bytes ' + start + '-' + end + '/' + totalSize;
                const expectedSize = end - start + 1;

                for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
                    if (isPaused) await waitIfPaused(rangeSignal);
                    if (rangeSignal.aborted) return;

                    let response;
                    let data;
                    let error;
                    try {
                        response = await fetch(url, {
                            credentials: 'include',
                            headers: { Range: 'bytes=' + start + '-' + end },
                            signal: rangeSignal
                        });
                        const contentRange = response.headers.get('Content-Range');
                        const rangeType = (response.headers.get('Content-Type') || '').toLowerCase();
                        if (response.status === 206 && !rangeType.startsWith('multipart/') &&
                            (!contentRange || contentRange.toLowerCase() === expectedRange)) {
                            data = await response.arrayBuffer();
                        } else {
                            const detail = response.status === 206 ? 'Unexpected Content-Range' : 'HTTP ' + response.status;
                            error = new Error(detail);
                            await response.body?.cancel();
                        }
                    } catch (requestError) {
                        error = requestError;
                    }

                    if (rangeSignal.aborted) return;
                    if (isUrlExpired(response)) {
                        urlExpired = true;
                        throw new Error('Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                    }
                    if (response && response.status === 200) {
                        throw new Error('Server ignored Range header. Cannot safely download in chunks.');
                    }
                    if (data && data.byteLength === expectedSize) {
                        storeChunk(index, data);
                        break;
                    }
                    if (attempt === MAX_RETRIES) {
                        const detail = data ? 'received ' + data.byteLength + '/' + expectedSize + ' bytes' : String(error);
                        throw new Error('Chunk ' + (index + 1) + ' failed: ' + detail);
                    }
                    await sleep(200 * attempt);
                }
            }
        }

        try {
            const concurrency = Math.min(MAX_CONCURRENT_RANGES, Math.floor(IN_FLIGHT_BYTES / chunkSize), chunks.length);
            const workers = Array.from({ length: concurrency - 1 }, () => worker());
            await Promise.all([readFirstChunk().then(worker), ...workers]);

            if (isPaused) await waitIfPaused();
            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalSize, percent(), null);
                cleanup();
                return true;
            }

            const blob = new Blob(chunks, { type: 'video/mp4' });
            if (blob.size !== totalSize) {
                throw new Error('Final size mismatch: ' + blob.size + '/' + totalSize);
            }

            triggerDownload(blob);
            report('completed', blob.size, blob.size, 100, null);
        } catch (err) {
            rangeController.abort();
            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalSize, percent(), null);
            } else if ((canFallback || firstRangeFailed) && !urlExpired) {
                return false;
            } else {
                report('error', bytesDownloaded, totalSize, percent(), err && err.message ? err.message : String(err));
            }
        }
        cleanup();
        return true;
    }
}
