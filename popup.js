document.addEventListener('DOMContentLoaded', () => {
    const MAX_CONCURRENT = 3;
    const activeStates = new Set(['starting', 'downloading', 'paused']);
    const statusLabels = {
        starting: 'Connecting…',
        downloading: 'Downloading',
        paused: 'Paused',
        completed: 'Saved to Downloads',
        cancelled: 'Cancelled',
        interrupted: 'Interrupted',
        error: 'Download failed'
    };
    const downloadContainer = document.getElementById('downloadContainer');
    const statusMessage = document.getElementById('statusMessage');
    const captureSwitch = document.getElementById('captureSwitch');
    const captureState = document.getElementById('captureState');
    const reloadBtn = document.getElementById('reloadBtn');
    const clearHistoryBtn = document.getElementById('clearHistoryBtn');
    const downloadAlert = document.getElementById('downloadAlert');
    const emptyState = document.getElementById('emptyState');
    const emptyTitle = document.getElementById('emptyTitle');
    const emptyHint = document.getElementById('emptyHint');

    const renderedItems = new Map();
    let progress = {};
    let requests = {};
    let currentTab;
    let enabled = false;
    let changingCapture = false;
    let refreshing = false;
    let statusTimeoutId;

    function formatBytes(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        let val = bytes;
        let i = 0;
        while (val >= 1024 && i < units.length - 1) {
            val /= 1024;
            i++;
        }
        const decimals = i === 0 ? 0 : (i === 1 ? 1 : 2);
        return val.toFixed(decimals) + ' ' + units[i];
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function icon(name) {
        const node = element('span', 'icon icon-' + name);
        node.setAttribute('aria-hidden', 'true');
        return node;
    }

    function actionButton(className, iconName, onClick) {
        const button = element('button', className);
        button.type = 'button';
        button.append(icon(iconName));
        button.addEventListener('click', onClick);
        return button;
    }

    function setStatus(text, isError = false, duration = 0) {
        clearTimeout(statusTimeoutId);
        statusMessage.textContent = text;
        statusMessage.classList.toggle('hidden', !text);
        statusMessage.classList.toggle('is-error', isError);
        if (duration) statusTimeoutId = setTimeout(() => setStatus(''), duration);
    }

    function isDriveTab(tab) {
        return Boolean(tab?.url?.startsWith('https://drive.google.com/'));
    }

    function renderEmptyState() {
        emptyState.classList.toggle('hidden', renderedItems.size > 0);
        if (!currentTab || !isDriveTab(currentTab)) {
            emptyTitle.textContent = 'Open a Drive video';
            emptyHint.textContent = 'Switch to a Google Drive video tab to detect it here.';
        } else if (enabled) {
            emptyTitle.textContent = 'Waiting for a video';
            emptyHint.textContent = 'Play the video on Drive. If it is already open, try Reload tab.';
        } else {
            emptyTitle.textContent = 'Turn on video detection';
            emptyHint.textContent = 'Enable detection above to find videos on this Drive tab.';
        }
    }

    function updateCaptureControls() {
        captureSwitch.setAttribute('aria-checked', String(enabled));
        captureState.textContent = enabled ? 'On' : 'Off';
        reloadBtn.classList.toggle('hidden', !enabled || !isDriveTab(currentTab));
        renderEmptyState();
    }

    function sendAction(message, onSuccess) {
        chrome.runtime.sendMessage(message, (response) => {
            const runtimeError = chrome.runtime.lastError;
            if (runtimeError || response?.success === false) {
                setStatus(response?.error || runtimeError?.message || 'Could not complete the action.', true, 5000);
                return;
            }
            if (onSuccess) onSuccess();
            refresh();
        });
    }

    function createVideoItem(requestId) {
        const card = element('article', 'video-item');
        card.dataset.requestId = requestId;
        const art = element('span', 'video-art');
        art.setAttribute('aria-hidden', 'true');
        art.append(icon('play'));

        const title = element('h3', 'video-title');
        const quality = element('span', 'quality-badge');
        const qualitySelect = element('select', 'quality-select hidden');
        const meta = element('div', 'video-meta');
        meta.append(quality, qualitySelect, element('span', '', 'MP4'));
        const info = element('div', 'video-info');
        info.append(title, meta);

        const download = actionButton('download-btn', 'download', () => {
            const message = { type: 'startDownload', requestId };
            if (!qualitySelect.classList.contains('hidden')) message.quality = qualitySelect.value;
            sendAction(message);
        });
        const downloadLabel = element('span', '');
        download.append(downloadLabel);

        const pause = actionButton('ctrl-btn pause-btn', 'pause', () => {
            const type = progress[requestId]?.status === 'paused' ? 'resumeDownload' : 'pauseDownload';
            sendAction({ type, requestId });
        });
        const pauseIcon = pause.firstElementChild;
        const cancel = actionButton('ctrl-btn cancel-btn', 'close', () =>
            sendAction({ type: 'cancelDownload', requestId }));

        const actions = element('div', 'video-actions');
        actions.append(download, pause, cancel);
        const row = element('div', 'video-row');
        row.append(art, info, actions);

        const progressState = element('span', 'progress-state');
        const progressBytes = element('span', 'progress-bytes');
        const text = element('div', 'progress-text');
        text.append(progressState, progressBytes);

        const bar = element('div', 'progress-bar');
        bar.setAttribute('role', 'progressbar');
        const fill = element('div', 'progress-fill');
        bar.append(fill);

        const note = element('p', 'progress-note');
        const transfer = element('p', 'transfer-text');
        const details = element('div', 'progress-wrap');
        details.append(text, bar, note, transfer);
        card.append(row, details);
        return { card, title, quality, qualitySelect, download, downloadLabel, pause, pauseIcon, cancel,
            progressState, progressBytes, bar, fill, note, transfer, details };
    }

    function renderQuality(item, request, downloadProgress, active) {
        const choices = Array.isArray(request.renditions) ? request.renditions.map(rendition => rendition.quality) : [];
        const select = item.qualitySelect;
        const showSelect = !active && choices.length > 1;
        const quality = downloadProgress?.quality || request.quality || '';
        item.quality.textContent = quality;
        item.quality.classList.toggle('hidden', showSelect || !quality);
        select.classList.toggle('hidden', !showSelect);
        select.setAttribute('aria-label', 'Download quality for ' + request.videoTitle);

        if (choices.length === select.options.length &&
            choices.every((choice, index) => choice === select.options[index].value)) return;

        const previous = select.options.length ? select.value : (downloadProgress?.quality ?? request.quality);
        select.replaceChildren(...choices.map(choice => new Option(choice === 'AUDIO' ? 'Audio' : choice || 'Default', choice)));
        select.value = choices.includes(previous) ? previous : request.quality || '';
    }

    function formatTransfer(transfer) {
        if (!transfer) return '';
        const { mode, probeStatus, hasContentRange, chunkSize, streamStatus, rangeFallback } = transfer;
        const probeLabel = probeStatus ? 'Range probe HTTP ' + probeStatus : 'No response to Range probe';

        if (mode === 'ranges') return 'Parallel ranges · ' + formatBytes(chunkSize) + ' per part';
        if (mode === 'probe') return probeStatus ? probeLabel : 'Testing range support…';
        if (mode === 'stream') {
            const streamLabel = streamStatus ? 'Single stream HTTP ' + streamStatus : 'Single stream';
            if (rangeFallback) return streamLabel + ' · Parallel ranges failed';
            const rangeDetail = probeStatus === 206 && !hasContentRange ? ', header unavailable' : '';
            return streamLabel + ' · ' + probeLabel + rangeDetail;
        }
        return '';
    }

    function renderCard(item, request, downloadProgress, limitReached) {
        const title = request.videoTitle || 'Untitled';
        const state = downloadProgress?.status || 'ready';
        const active = activeStates.has(state);
        const paused = state === 'paused';
        const saved = state === 'completed';
        const action = state === 'ready' ? 'Download' : saved ? 'Download again' : 'Retry';
        const focused = document.activeElement;

        item.card.dataset.state = state;
        if (item.title.textContent !== title) item.title.textContent = title;
        item.title.title = title;
        renderQuality(item, request, downloadProgress, active);

        item.download.classList.toggle('hidden', active);
        item.download.disabled = !active && limitReached;
        item.downloadLabel.textContent = limitReached ? 'Wait' : action;
        item.download.title = limitReached ? 'Three downloads are already active' : action;
        item.download.setAttribute('aria-label', action + ' ' + title);
        item.pause.classList.toggle('hidden', !active);
        item.pauseIcon.className = 'icon icon-' + (paused ? 'play' : 'pause');
        item.pause.title = paused ? 'Resume' : 'Pause';
        item.pause.setAttribute('aria-label', item.pause.title + ' ' + title);
        item.cancel.classList.toggle('hidden', !active);
        item.cancel.title = 'Cancel';
        item.cancel.setAttribute('aria-label', 'Cancel ' + title);
        if (active && focused === item.download) {
            item.pause.focus({ preventScroll: true });
        } else if (!active && !item.download.disabled && (focused === item.pause || focused === item.cancel)) {
            item.download.focus({ preventScroll: true });
        }
        item.details.classList.toggle('hidden', state === 'ready');
        if (state === 'ready') return;

        const percent = Math.max(0, Math.min(100, downloadProgress.percent || 0));
        const received = formatBytes(downloadProgress.completed);
        const total = downloadProgress.total ? formatBytes(downloadProgress.total) : '';
        const activeBytes = total ? received + ' / ' + total : received;
        const showPercent = active && state !== 'starting' && Boolean(total);
        const savedQuality = saved && downloadProgress.quality && !item.qualitySelect.classList.contains('hidden');
        const statusDetail = showPercent ? ' · ' + percent + '%' : savedQuality ? ' · ' + downloadProgress.quality : '';
        item.progressState.textContent = (statusLabels[state] || 'Download') + statusDetail;
        item.progressBytes.textContent = state === 'starting' ? '' : active ? activeBytes :
            (saved || downloadProgress.completed ? received : '');
        item.bar.classList.toggle('hidden', !active);
        item.bar.setAttribute('aria-label', 'Download progress for ' + title);
        if (total) {
            item.bar.setAttribute('aria-valuenow', String(percent));
        } else {
            item.bar.removeAttribute('aria-valuenow');
        }
        item.fill.style.width = percent + '%';

        item.note.textContent = downloadProgress.error || '';
        item.note.classList.toggle('hidden', !item.note.textContent);
        item.transfer.textContent = saved ? '' : formatTransfer(downloadProgress.transfer);
        item.transfer.classList.toggle('hidden', !item.transfer.textContent);
    }

    function syncList() {
        const matching = Object.entries(requests)
            .filter(([, request]) => request.lastItagUrl && request.videoTitle)
            .sort(([, a], [, b]) => (b.capturedAt || b.timestamp || 0) - (a.capturedAt || a.timestamp || 0));

        const activeCount = Object.values(progress).filter(entry => activeStates.has(entry?.status)).length;
        const seen = new Set();
        let next = downloadContainer.firstElementChild;

        for (const [id, request] of matching) {
            seen.add(id);
            let item = renderedItems.get(id);
            if (!item) {
                item = createVideoItem(id);
                renderedItems.set(id, item);
            }
            if (item.card !== next) downloadContainer.insertBefore(item.card, next);
            next = item.card.nextElementSibling;
            renderCard(item, request, progress[id], activeCount >= MAX_CONCURRENT);
        }

        for (const [id, item] of renderedItems) {
            if (!seen.has(id)) {
                item.card.remove();
                renderedItems.delete(id);
            }
        }

        clearHistoryBtn.disabled = !matching.some(([id]) => !activeStates.has(progress[id]?.status));
        downloadAlert.classList.toggle('hidden', activeCount === 0);
        renderEmptyState();
    }

    function refresh() {
        if (refreshing) return;
        refreshing = true;
        chrome.runtime.sendMessage({ type: 'getRequests' }, (requestResponse) => {
            if (chrome.runtime.lastError || !requestResponse?.requests) {
                refreshing = false;
                return;
            }
            chrome.runtime.sendMessage({ type: 'getProgress' }, (progressResponse) => {
                refreshing = false;
                if (chrome.runtime.lastError) return;
                requests = requestResponse.requests;
                progress = progressResponse?.progress || {};
                syncList();
            });
        });
    }

    function hasActiveDownloadOnTab(tabId) {
        return Object.entries(progress).some(([id, entry]) =>
            requests[id]?.tabId === tabId && activeStates.has(entry?.status));
    }

    captureSwitch.addEventListener('click', () => {
        if (changingCapture) return;
        changingCapture = true;
        const next = !enabled;
        setStatus('');
        chrome.storage.local.set({ extensionEnabled: next }, () => {
            if (chrome.runtime.lastError) {
                changingCapture = false;
                setStatus('Could not change video detection.', true, 5000);
                return;
            }
            enabled = next;
            updateCaptureControls();
            if (!currentTab) {
                changingCapture = false;
                return;
            }
            chrome.runtime.sendMessage({
                type: 'setEnabled',
                enabled,
                tabId: currentTab.id,
                url: currentTab.url
            }, (response) => {
                changingCapture = false;
                if (chrome.runtime.lastError || response?.success === false) {
                    setStatus('Could not update video detection for this tab.', true, 5000);
                    return;
                }
                if (enabled && response?.isDriveTab === false) {
                    setStatus('Open a Google Drive video to start detection.', false, 5000);
                } else if (enabled && !hasActiveDownloadOnTab(currentTab.id)) {
                    chrome.tabs.reload(currentTab.id);
                }
                refresh();
            });
        });
    });

    reloadBtn.addEventListener('click', () => {
        if (!isDriveTab(currentTab)) return;
        if (hasActiveDownloadOnTab(currentTab.id)) {
            setStatus('Finish or cancel the active download before reloading this tab.', true, 5000);
            return;
        }
        chrome.tabs.reload(currentTab.id, () => {
            if (chrome.runtime.lastError) {
                setStatus('Could not reload the Drive tab.', true, 5000);
            } else {
                setStatus('Drive tab reloaded.', false, 2500);
            }
        });
    });

    clearHistoryBtn.addEventListener('click', () => {
        sendAction({ type: 'clearHistory' }, () => setStatus('History cleared.', false, 2500));
    });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        currentTab = tabs[0];
        chrome.storage.local.get(['extensionEnabled'], (result) => {
            enabled = Boolean(result?.extensionEnabled);
            captureSwitch.disabled = false;
            updateCaptureControls();
            refresh();
            setInterval(refresh, 500);
        });
    });
});
