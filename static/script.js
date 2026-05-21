// ============================================================
// CONFIGURATION
// ============================================================
const CONFIG = {
    SYNC_INTERVAL: 2000,              // ms - host broadcasts position
    FORCE_SYNC_SEEK_DELAY: 300,       // ms - delay after seek before playing
    AUTO_SYNC_THRESHOLD: 2.0,         // seconds - drift before auto-correction
    AUTO_SYNC_COOLDOWN: 8000,         // ms - min time between auto-corrections
    AUTO_SYNC_CHECK_INTERVAL: 3000,   // ms - how often viewers check drift
    MAX_AUTO_SYNC_RETRIES: 2,         // max auto-corrections before force sync
    FORCE_SYNC_RETRY_DELAY: 10000,    // ms - wait before force sync if auto fails
    SYNC_BADGE_DISPLAY_TIME: 2500     // ms - show "Synced!" badge duration
};

// ============================================================
// STATE
// ============================================================
const state = {
    isHost: false,
    isYouTubeVideo: false,
    currentVideoId: null,
    playerReady: false,
    playerState: -1,          // -1=unstarted, 0=ended, 1=playing, 2=paused, 3=buffering
    currentTime: 0,
    videoDuration: 0,
    isSeeking: false,
    hostCurrentTime: 0,
    hostPlaybackRate: 1,
    hostPlayerState: 1,       // what state the host is in
    hostSyncTimestamp: 0,     // when we last received host sync data
    isPlayerPlaying: false,
    syncInProgress: false,
    lastAutoSyncTime: 0,
    autoSyncRetryCount: 0,
    isMuted: false,
    currentVolume: 100,
    urlHistoryItems: [],
    lastKnownGoodTime: 0,     // last verified good position
    lastHostTimeUpdate: 0     // timestamp of last host time broadcast
};

// ============================================================
// DOM REFS
// ============================================================
const DOM = {};

// ============================================================
// SOCKET
// ============================================================
const socket = io();

// ============================================================
// UTILITY
// ============================================================
function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function extractYouTubeId(url) {
    const patterns = [
        /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
        /^([a-zA-Z0-9_-]{11})$/
    ];
    for (const p of patterns) {
        const m = url.match(p);
        if (m) return m[1];
    }
    return null;
}

function sendCommand(func, args) {
    if (!DOM.player || !DOM.player.contentWindow) return;
    const msg = JSON.stringify({
        event: 'command',
        func: func,
        args: args !== undefined ? args : ''
    });
    DOM.player.contentWindow.postMessage(msg, '*');
}

// ============================================================
// PLAYER MANAGEMENT
// ============================================================
function loadYouTubeVideo(videoId) {
    state.isYouTubeVideo = true;
    state.currentVideoId = videoId;
    DOM.noEmbedMessage.style.display = 'none';
    DOM.fallbackLink.style.display = 'none';
    const embedUrl = `https://www.youtube.com/embed/${videoId}?enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}&widgetid=1&autoplay=0`;
    DOM.player.src = embedUrl;
    updateHostControls();
}

function loadRegularUrl(url) {
    state.isYouTubeVideo = false;
    state.currentVideoId = null;
    DOM.noEmbedMessage.style.display = 'none';
    DOM.fallbackLink.style.display = 'none';
    DOM.player.src = url;
    updateHostControls();
}

function showNonEmbeddable(videoId, directUrl) {
    state.isYouTubeVideo = false;
    state.currentVideoId = null;
    DOM.player.src = 'about:blank';
    DOM.directLinkBtn.href = directUrl;
    DOM.noEmbedMessage.style.display = 'flex';
    DOM.fallbackLink.style.display = 'none';
    updateHostControls();
}

function updateHostControls() {
    if (state.isHost) {
        if (state.isYouTubeVideo && state.currentVideoId) {
            DOM.ytControls.style.display = 'grid';
            DOM.noYtControls.style.display = 'none';
        } else {
            DOM.ytControls.style.display = 'none';
            DOM.noYtControls.style.display = 'block';
        }
    }
}

// ============================================================
// URL HANDLING
// ============================================================
function processUrl(url) {
    const videoId = extractYouTubeId(url);
    if (videoId) {
        const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
        loadYouTubeVideo(videoId);
        DOM.fallbackUrl.href = youtubeUrl;
        DOM.fallbackLink.style.display = 'block';
        addToHistory(url);
    } else {
        loadRegularUrl(url);
        DOM.fallbackLink.style.display = 'none';
        addToHistory(url);
    }
}

function addToHistory(url) {
    state.urlHistoryItems = state.urlHistoryItems.filter(u => u !== url);
    state.urlHistoryItems.unshift(url);
    if (state.urlHistoryItems.length > 20) state.urlHistoryItems.pop();
    renderUrlHistory();
}

function renderUrlHistory() {
    if (state.urlHistoryItems.length === 0) {
        DOM.urlHistory.innerHTML = '<div class="empty-state">No URLs sent yet.</div>';
        return;
    }
    DOM.urlHistory.innerHTML = state.urlHistoryItems.map(url =>
        `<div class="url-history-item" onclick="processUrl('${url.replace(/'/g, "\\'")}')">${escapeHtml(url)}</div>`
    ).join('');
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ============================================================
// SYNC SYSTEM — IMPROVED
// ============================================================

/**
 * Smart Auto-Sync for Viewers
 * 
 * Logic:
 * - Only correct if host is PLAYING (state=1)
 * - Only correct if we are NOT buffering (state=3)
 * - Only correct if drift > threshold AND it's been long enough since last correction
 * - Do ONE clean cycle: pause → seek → resume (no continuous skipping)
 * - If auto-correction fails repeatedly → trigger force sync
 */
function checkDriftAndCorrect() {
    // Only viewers need to auto-correct
    if (state.isHost) return;
    
    // Don't interfere if a sync is already in progress
    if (state.syncInProgress) return;
    
    // Must have YouTube video loaded and player ready
    if (!state.isYouTubeVideo || !state.currentVideoId || !state.playerReady) return;
    
    // Don't correct if player hasn't started yet (state -1 or 0)
    if (state.playerState === -1 || state.playerState === 0) return;
    
    // Don't correct if we're buffering — let it resolve naturally
    if (state.playerState === 3) return;
    
    // Don't correct if host is paused — no point syncing position on a paused video
    if (state.hostPlayerState !== 1) return;
    
    // Don't correct if we haven't received host data recently
    const now = Date.now();
    if (now - state.lastHostTimeUpdate > 10000) return; // No host data for 10s
    
    // Respect cooldown between corrections
    if (now - state.lastAutoSyncTime < CONFIG.AUTO_SYNC_COOLDOWN) return;
    
    // Calculate estimated host time
    const timeSinceHostUpdate = (now - state.lastHostTimeUpdate) / 1000;
    let estimatedHostTime;
    
    if (state.hostPlayerState === 1) {
        // Host is playing — estimate forward from last known position
        estimatedHostTime = state.hostCurrentTime + timeSinceHostUpdate;
    } else {
        // Host is paused — time is static
        estimatedHostTime = state.hostCurrentTime;
    }
    
    // Clamp to valid range
    estimatedHostTime = Math.max(0, Math.min(estimatedHostTime, state.videoDuration));
    
    // Calculate drift
    const drift = Math.abs(state.currentTime - estimatedHostTime);
    
    // Only correct if drift exceeds threshold
    if (drift <= CONFIG.AUTO_SYNC_THRESHOLD) {
        // Everything is fine — reset retry counter
        state.autoSyncRetryCount = 0;
        return;
    }
    
    // ===== WE NEED TO CORRECT =====
    state.autoSyncRetryCount++;
    state.lastAutoSyncTime = now;
    
    console.log(
        `Auto-sync: drift=${drift.toFixed(2)}s, ` +
        `local=${state.currentTime.toFixed(2)}, ` +
        `host_est=${estimatedHostTime.toFixed(2)}, ` +
        `retry=${state.autoSyncRetryCount}/${CONFIG.MAX_AUTO_SYNC_RETRIES}`
    );
    
    // Check if we've retried too many times
    if (state.autoSyncRetryCount > CONFIG.MAX_AUTO_SYNC_RETRIES) {
        console.log('Auto-sync failed repeatedly — triggering force sync');
        triggerViewerForceSync();
        return;
    }
    
    // Perform clean correction: pause → seek → resume
    performCleanCorrection(estimatedHostTime);
}

/**
 * Clean correction: pause → seek → resume
 * No continuous skipping — just one smooth adjustment
 */
function performCleanCorrection(targetTime) {
    state.syncInProgress = true;
    
    const driftAmount = Math.abs(state.currentTime - targetTime);
    
    // Show badge
    DOM.viewerSyncBadge.textContent = `🔄 Syncing (${driftAmount.toFixed(1)}s off)`;
    DOM.viewerSyncBadge.className = 'viewer-sync-badge syncing';
    DOM.viewerSyncBadge.style.display = 'block';
    
    // Step 1: Pause
    sendCommand('pauseVideo');
    
    // Step 2: Seek to target position
    const seekTime = Math.max(0, Math.min(targetTime, state.videoDuration));
    sendCommand('seekTo', [seekTime, true]);
    
    // Step 3: After seek lands, resume if host is playing
    setTimeout(() => {
        if (state.hostPlayerState === 1) {
            sendCommand('playVideo');
            state.isPlayerPlaying = true;
        }
        
        state.syncInProgress = false;
        
        // Update badge to show success
        DOM.viewerSyncBadge.textContent = '✅ Synced';
        DOM.viewerSyncBadge.className = 'viewer-sync-badge synced';
        
        setTimeout(() => {
            DOM.viewerSyncBadge.style.display = 'none';
        }, CONFIG.SYNC_BADGE_DISPLAY_TIME);
        
    }, CONFIG.FORCE_SYNC_SEEK_DELAY);
}

/**
 * Force sync — when auto-correction keeps failing
 * Does the same thing but with more aggressive seeking
 */
function triggerViewerForceSync() {
    state.syncInProgress = true;
    state.autoSyncRetryCount = 0;
    
    DOM.viewerSyncBadge.textContent = '🔄 Force syncing...';
    DOM.viewerSyncBadge.className = 'viewer-sync-badge syncing';
    DOM.viewerSyncBadge.style.display = 'block';
    
    // Pause
    sendCommand('pauseVideo');
    state.isPlayerPlaying = false;
    
    // Seek to host's exact last known position
    const seekTime = Math.max(0, Math.min(state.hostCurrentTime, state.videoDuration));
    sendCommand('seekTo', [seekTime, true]);
    
    // Resume after seek
    setTimeout(() => {
        if (state.hostPlayerState === 1) {
            sendCommand('playVideo');
            state.isPlayerPlaying = true;
        }
        
        DOM.viewerSyncBadge.textContent = '✅ Synced';
        DOM.viewerSyncBadge.className = 'viewer-sync-badge synced';
        
        setTimeout(() => {
            DOM.viewerSyncBadge.style.display = 'none';
            state.syncInProgress = false;
        }, CONFIG.SYNC_BADGE_DISPLAY_TIME);
    }, CONFIG.FORCE_SYNC_SEEK_DELAY);
}

/**
 * Host force sync — manual button
 */
function hostForceSyncAll() {
    if (!state.isHost || !state.isYouTubeVideo || !state.currentVideoId) return;
    
    DOM.forceSyncBtn.disabled = true;
    DOM.forceSyncBtn.textContent = '⏳ Syncing all...';
    
    socket.emit('force_sync', {});
    
    setTimeout(() => {
        DOM.forceSyncBtn.disabled = false;
        DOM.forceSyncBtn.textContent = '🔄 Force Sync All Clients';
    }, 1500);
}

/**
 * Viewer receives force sync from host
 */
function handleForceSync(data) {
    if (state.isHost) return;
    if (!state.isYouTubeVideo || !state.currentVideoId) return;
    
    state.syncInProgress = true;
    state.autoSyncRetryCount = 0;
    state.lastAutoSyncTime = Date.now();
    
    DOM.viewerSyncBadge.textContent = '🔄 Host syncing all...';
    DOM.viewerSyncBadge.className = 'viewer-sync-badge syncing';
    DOM.viewerSyncBadge.style.display = 'block';
    
    // Pause
    sendCommand('pauseVideo');
    state.isPlayerPlaying = false;
    
    // Seek to host's position
    const seekTime = data.currentTime || 0;
    state.hostPlaybackRate = data.playbackRate || 1;
    state.hostPlayerState = data.playerState !== undefined ? data.playerState : 1;
    sendCommand('seekTo', [seekTime, true]);
}

function handlePlayAll(data) {
    if (state.isHost) return;
    if (!state.isYouTubeVideo || !state.currentVideoId) return;
    
    // Set playback rate
    if (state.hostPlaybackRate !== 1) {
        sendCommand('setPlaybackRate', [state.hostPlaybackRate]);
    }
    
    // Play if host was playing
    const shouldPlay = data.playerState !== undefined ? data.playerState === 1 : true;
    if (shouldPlay) {
        sendCommand('playVideo');
        state.isPlayerPlaying = true;
    }
    
    DOM.viewerSyncBadge.textContent = '✅ All synced!';
    DOM.viewerSyncBadge.className = 'viewer-sync-badge synced';
    
    setTimeout(() => {
        DOM.viewerSyncBadge.style.display = 'none';
        state.syncInProgress = false;
    }, CONFIG.SYNC_BADGE_DISPLAY_TIME);
}

// ============================================================
// SOCKET HANDLERS
// ============================================================
function setupSocketHandlers() {
    socket.on('connect', function() {
        DOM.roleBadge.textContent = 'Connected';
        DOM.roleBadge.className = 'badge badge-viewer';
    });

    socket.on('client_count', function(data) {
        DOM.clientCountBadge.textContent = `👥 ${data.count} connected`;
    });

    socket.on('host_assigned', function(data) {
        state.isHost = true;
        DOM.roleBadge.textContent = '⭐ Host';
        DOM.roleBadge.className = 'badge badge-host';
        DOM.becomeHostBtn.style.display = 'none';
        DOM.releaseHostBtn.style.display = 'inline-block';
        DOM.urlInput.disabled = false;
        DOM.sendUrlBtn.disabled = false;
        DOM.hostControlsPanel.style.display = 'block';
        updateHostControls();
    });

    socket.on('new_host', function(data) {
        if (!state.isHost) {
            DOM.roleBadge.textContent = 'Viewer';
            DOM.roleBadge.className = 'badge badge-viewer';
        }
    });

    socket.on('host_disconnected', function() {
        if (state.isHost) {
            state.isHost = false;
            DOM.roleBadge.textContent = 'Disconnected';
            DOM.roleBadge.className = 'badge badge-viewer';
            DOM.becomeHostBtn.style.display = 'inline-block';
            DOM.releaseHostBtn.style.display = 'none';
            DOM.urlInput.disabled = true;
            DOM.sendUrlBtn.disabled = true;
            DOM.hostControlsPanel.style.display = 'none';
        }
    });

    socket.on('url_update', function(data) {
        if (!state.isHost) {
            processUrl(data.url);
        }
    });

    socket.on('yt_command', function(data) {
        if (state.isHost) return;
        if (data.func === 'playVideo') {
            state.isPlayerPlaying = true;
        } else if (data.func === 'pauseVideo') {
            state.isPlayerPlaying = false;
        }
        sendCommand(data.func, data.args);
    });

    socket.on('force_sync', handleForceSync);
    socket.on('play_all', handlePlayAll);

    socket.on('yt_sync', function(data) {
        // Store host time data for drift calculation
        if (!state.isHost) {
            state.hostCurrentTime = data.currentTime || 0;
            state.hostPlaybackRate = data.playbackRate || 1;
            state.hostPlayerState = data.playerState !== undefined ? data.playerState : 1;
            state.lastHostTimeUpdate = Date.now();
        }
    });

    socket.on('mute_all', function(data) {
        if (state.isHost) return;
        if (!state.isYouTubeVideo || !state.currentVideoId) return;
        const vol = data.muted ? 0 : (data.volume || 100);
        sendCommand('setVolume', [vol]);
    });
}

// ============================================================
// YOUTUBE MESSAGE HANDLER
// ============================================================
function setupYouTubeMessageHandler() {
    window.addEventListener('message', function(event) {
        if (!event.data || typeof event.data !== 'string') return;
        
        try {
            const data = JSON.parse(event.data);
            
            if (data.event === 'onReady') {
                state.playerReady = true;
                if (state.isYouTubeVideo && state.currentVideoId) {
                    sendCommand('getDuration');
                    sendCommand('getVolume');
                }
            }
            
            if (data.event === 'onStateChange') {
                state.playerState = data.info;
                if (data.info === 1) state.isPlayerPlaying = true;
                else if (data.info === 2) state.isPlayerPlaying = false;
                // state 3 = buffering — we ignore this for sync purposes
            }
            
            if (data.event === 'onVolumeChange') {
                const vol = data.info.volume || 100;
                state.currentVolume = vol;
                DOM.volumeSlider.value = vol;
                DOM.volumeDisplay.textContent = vol + '%';
            }
            
            if (data.event === 'infoDelivery' && data.info && data.info.currentTime !== undefined) {
                state.currentTime = data.info.currentTime;
                state.videoDuration = data.info.duration || state.videoDuration;
                
                if (state.isHost && !state.isSeeking) {
                    // Update seekbar
                    DOM.seekbar.value = state.videoDuration > 0 ? 
                        (state.currentTime / state.videoDuration) * 100 : 0;
                    DOM.currentTimeDisplay.textContent = formatTime(state.currentTime);
                    DOM.durationDisplay.textContent = formatTime(state.videoDuration);
                    
                    // Store for sync
                    state.hostCurrentTime = state.currentTime;
                    state.hostPlaybackRate = data.info.playbackRate || 1;
                    state.hostPlayerState = state.playerState;
                    
                    // Broadcast to server
                    socket.emit('yt_sync', {
                        currentTime: state.currentTime,
                        playbackRate: state.hostPlaybackRate,
                        playerState: state.playerState
                    });
                }
            }
            
        } catch (e) {
            // Ignore non-JSON messages
        }
    });
}

// ============================================================
// HOST CONTROLS
// ============================================================
function setupHostControls() {
    DOM.playBtn.addEventListener('click', function() {
        sendCommand('playVideo');
        state.isPlayerPlaying = true;
        socket.emit('yt_command', { func: 'playVideo', args: '' });
    });

    DOM.pauseBtn.addEventListener('click', function() {
        sendCommand('pauseVideo');
        state.isPlayerPlaying = false;
        socket.emit('yt_command', { func: 'pauseVideo', args: '' });
    });

    DOM.seekBackBtn.addEventListener('click', function() {
        const newTime = Math.max(0, state.currentTime - 15);
        sendCommand('seekTo', [newTime, true]);
        socket.emit('yt_command', { func: 'seekTo', args: [newTime, true] });
    });

    DOM.seekFwdBtn.addEventListener('click', function() {
        const newTime = Math.min(state.videoDuration, state.currentTime + 15);
        sendCommand('seekTo', [newTime, true]);
        socket.emit('yt_command', { func: 'seekTo', args: [newTime, true] });
    });

    DOM.seekbar.addEventListener('input', function() {
        if (!state.videoDuration) return;
        state.isSeeking = true;
        const seekTime = (DOM.seekbar.value / 100) * state.videoDuration;
        DOM.currentTimeDisplay.textContent = formatTime(seekTime);
    });

    DOM.seekbar.addEventListener('change', function() {
        if (!state.videoDuration) return;
        const seekTime = (DOM.seekbar.value / 100) * state.videoDuration;
        sendCommand('seekTo', [seekTime, true]);
        socket.emit('yt_command', { func: 'seekTo', args: [seekTime, true] });
        setTimeout(() => { state.isSeeking = false; }, 200);
    });

    DOM.volumeSlider.addEventListener('input', function() {
        const vol = parseInt(DOM.volumeSlider.value);
        state.currentVolume = vol;
        DOM.volumeDisplay.textContent = vol + '%';
        sendCommand('setVolume', [vol]);
        socket.emit('yt_command', { func: 'setVolume', args: [vol] });
    });

    DOM.muteBtn.addEventListener('click', function() {
        state.isMuted = !state.isMuted;
        DOM.muteBtn.textContent = state.isMuted ? '🔇 Unmute' : '🔊 Mute';
        if (state.isMuted) {
            sendCommand('mute');
        } else {
            sendCommand('unMute');
            sendCommand('setVolume', [state.currentVolume]);
        }
        socket.emit('mute_all', { 
            muted: state.isMuted, 
            volume: state.currentVolume 
        });
    });

    DOM.fullscreenBtn.addEventListener('click', function() {
        const wrapper = document.getElementById('playerWrapper');
        if (wrapper.requestFullscreen) {
            wrapper.requestFullscreen();
        } else if (wrapper.webkitRequestFullscreen) {
            wrapper.webkitRequestFullscreen();
        } else if (wrapper.msRequestFullscreen) {
            wrapper.msRequestFullscreen();
        }
    });

    // Force sync button removed from host controls
}

// ============================================================
// GENERAL UI
// ============================================================
function setupGeneralUI() {
    DOM.becomeHostBtn.addEventListener('click', function() {
        socket.emit('become_host');
    });

    DOM.releaseHostBtn.addEventListener('click', function() {
        state.isHost = false;
        DOM.roleBadge.textContent = 'Viewer';
        DOM.roleBadge.className = 'badge badge-viewer';
        DOM.becomeHostBtn.style.display = 'inline-block';
        DOM.releaseHostBtn.style.display = 'none';
        DOM.urlInput.disabled = true;
        DOM.sendUrlBtn.disabled = true;
        DOM.hostControlsPanel.style.display = 'none';
        socket.emit('release_host');
    });

    DOM.sendUrlBtn.addEventListener('click', function() {
        const url = DOM.urlInput.value.trim();
        if (!url) return;
        processUrl(url);
        socket.emit('url_update', { url: url });
        DOM.urlInput.value = '';
    });

    DOM.urlInput.addEventListener('keypress', function(e) {
        if (e.key === 'Enter') {
            DOM.sendUrlBtn.click();
        }
    });
}

// ============================================================
// INTERVALS
// ============================================================
function setupIntervals() {
    // Host: broadcast position for sync (every 2 seconds)
    setInterval(function() {
        if (state.isHost && state.isYouTubeVideo && state.playerReady) {
            sendCommand('getCurrentTime');
            sendCommand('getPlaybackRate');
        }
    }, CONFIG.SYNC_INTERVAL);
    
    // Viewer: check drift and auto-correct (every 3 seconds)
    setInterval(checkDriftAndCorrect, CONFIG.AUTO_SYNC_CHECK_INTERVAL);
}

// ============================================================
// INIT
// ============================================================
document.addEventListener('DOMContentLoaded', function() {
    // DOM refs
    DOM.player = document.getElementById('player');
    DOM.becomeHostBtn = document.getElementById('becomeHostBtn');
    DOM.releaseHostBtn = document.getElementById('releaseHostBtn');
    DOM.roleBadge = document.getElementById('roleBadge');
    DOM.clientCountBadge = document.getElementById('clientCountBadge');
    DOM.urlInput = document.getElementById('urlInput');
    DOM.sendUrlBtn = document.getElementById('sendUrlBtn');
    DOM.hostControlsPanel = document.getElementById('hostControlsPanel');
    DOM.ytControls = document.getElementById('ytControls');
    DOM.noYtControls = document.getElementById('noYtControls');
    DOM.noEmbedMessage = document.getElementById('noEmbedMessage');
    DOM.directLinkBtn = document.getElementById('directLinkBtn');
    DOM.fallbackLink = document.getElementById('fallbackLink');
    DOM.fallbackUrl = document.getElementById('fallbackUrl');
    DOM.viewerSyncBadge = document.getElementById('viewerSyncBadge');
    DOM.clientsList = document.getElementById('clientsList');
    DOM.urlHistory = document.getElementById('urlHistory');
    DOM.seekbar = document.getElementById('seekbar');
    DOM.currentTimeDisplay = document.getElementById('currentTimeDisplay');
    DOM.durationDisplay = document.getElementById('durationDisplay');
    DOM.volumeSlider = document.getElementById('volumeSlider');
    DOM.volumeDisplay = document.getElementById('volumeDisplay');
    DOM.playBtn = document.getElementById('playBtn');
    DOM.pauseBtn = document.getElementById('pauseBtn');
    DOM.seekBackBtn = document.getElementById('seekBackBtn');
    DOM.seekFwdBtn = document.getElementById('seekFwdBtn');
    DOM.muteBtn = document.getElementById('muteBtn');
    DOM.fullscreenBtn = document.getElementById('fullscreenBtn');
    // Force sync button DOM ref removed
    
    // Init systems
    setupSocketHandlers();
    setupYouTubeMessageHandler();
    setupHostControls();
    setupGeneralUI();
    setupIntervals();
    
    renderUrlHistory();
    
    console.log('LAN URL Controller initialized');
    console.log('Config:', CONFIG);
});