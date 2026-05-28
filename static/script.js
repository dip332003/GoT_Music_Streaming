// ========================
// Configuration
// ========================
const SYNC_INTERVAL = 3000;
const SYNC_THRESHOLD = 2.0;
const SYNC_CORRECT_COOLDOWN = 1500;

// ========================
// YouTube IFrame API Setup
// ========================
let ytPlayer = null;
let ytVideoId = null;
let isYouTubeActive = false;
let ytReady = false;
let pendingVideoId = null;
let isSeeking = false;

// Audio streaming state
let audioElement = null;
let isAudioMode = false;
let audioStreamId = null;
let audioSyncInterval = null;

// Sync state
let syncInterval = null;
let lastSyncTime = 0;
let lastCorrectionTime = 0;
let isCurrentlySyncing = false;
let hostCurrentTime = 0;
let hostPlayerState = 1;
let hostPlaybackRate = 1;
let syncDriftDisplay = 0;

// RTT tracking for adaptive sync
let clientLatencies = {};

// Socket.IO
let socket;
let isHost = false;
let mySid = null;
let currentRawUrl = '';
let seekBarInterval = null;

// ========================
// YouTube IFrame API Loading
// ========================
const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
const firstScript = document.getElementsByTagName('script')[0];
firstScript.parentNode.insertBefore(tag, firstScript);

function onYouTubeIframeAPIReady() {
    ytReady = true;
    if (pendingVideoId) {
        initYTPlayer(pendingVideoId);
        pendingVideoId = null;
    }
}

function initYTPlayer(videoId) {
    const container = document.getElementById('ytPlayerContainer');
    container.innerHTML = '';
    ytPlayer = new YT.Player('ytPlayerContainer', {
        height: '100%',
        width: '100%',
        videoId: videoId,
        playerVars: {
            autoplay: 1,
            controls: 0,
            disablekb: 0,
            enablejsapi: 1,
            fs: 0,
            modestbranding: 1,
            rel: 0,
            origin: window.location.origin
        },
        events: {
            'onReady': onPlayerReady,
            'onStateChange': onPlayerStateChange,
            'onError': onPlayerError
        }
    });
}

function onPlayerReady(event) {
    isYouTubeActive = true;
    if (isHost) {
        document.getElementById('ytControls').classList.add('visible');
        startSyncBroadcaster();
        startSeekBarUpdater();
    } else {
        startSyncReceiver();
    }
    event.target.playVideo();
}

function onPlayerStateChange(event) {
    const badge = document.getElementById('ytStatusBadge');
    if (event.data === YT.PlayerState.PLAYING) {
        badge.textContent = '▶ Playing';
        badge.style.color = '#4caf50';
    } else if (event.data === YT.PlayerState.PAUSED) {
        badge.textContent = '⏸ Paused';
        badge.style.color = '#ff9800';
    } else if (event.data === YT.PlayerState.ENDED) {
        badge.textContent = '⏹ Ended';
        badge.style.color = '#888';
        stopSyncBroadcaster();
    } else if (event.data === YT.PlayerState.BUFFERING) {
        badge.textContent = '⏳ Loading...';
        badge.style.color = '#00d2ff';
    }
}

function onPlayerError(event) {
    console.log('YT Error:', event.data);
    if (event.data === 101 || event.data === 150) {
        // Embed restricted — fall back to audio streaming
        showToast('Embed restricted — switching to audio streaming');
        switchToAudioStream(ytVideoId);
    } else {
        showToast('YouTube error: ' + event.data);
    }
}

// ========================
// Audio Streaming Mode
// ========================
function switchToAudioStream(videoId) {
    if (!videoId) {
        console.error('[Audio] No video ID provided');
        return;
    }
    
    console.log('[Audio] Switching to audio mode for video:', videoId);
    
    document.getElementById('ytPlayerContainer').style.display = 'none';
    document.getElementById('restrictedMsg').classList.remove('visible');
    document.getElementById('genericFrame').style.display = 'none';
    
    const audioContainer = document.getElementById('audioPlayerContainer');
    audioContainer.classList.add('visible');
    
    isYouTubeActive = false;
    isAudioMode = true;
    audioStreamId = videoId;
    
    // Reset audio player UI
    document.getElementById('audioCurrentTime').textContent = '0:00';
    document.getElementById('audioDuration').textContent = '0:00';
    document.getElementById('audioSeekBar').value = 0;
    document.getElementById('audioSeekBar').disabled = false;
    document.getElementById('audioPlayPauseBtn').textContent = '▶';
    
    // Show loading state
    document.getElementById('audioLoading').textContent = '⏳ Extracting audio from YouTube...';
    document.getElementById('audioLoading').classList.add('visible');
    document.getElementById('audioTitle').textContent = 'Extracting audio...';
    
    // Request audio stream from server
    socket.emit('request_audio_stream', { videoId: videoId });
    
    // Start sync if host
    if (isHost) {
        document.getElementById('ytControls').classList.add('visible');
        startAudioSyncBroadcaster();
    } else {
        startAudioSyncReceiver();
    }
}

function initAudioPlayer(streamUrl, title) {
    if (audioElement) {
        audioElement.pause();
        audioElement.src = '';
        audioElement.load();
        audioElement = null;
    }
    
    audioElement = new Audio();
    audioElement.crossOrigin = 'anonymous';
    audioElement.preload = 'auto';
    
    // Don't set type - let the browser detect it from the server response
    audioElement.src = streamUrl;
    
    document.getElementById('audioTitle').textContent = title || 'Audio Stream';
    document.getElementById('audioSubtitle').textContent = 'Server-streamed audio';
    document.getElementById('audioLoading').classList.remove('visible');
    
    // Clear any previous error state on the seekbar
    document.getElementById('audioSeekBar').disabled = false;
    
    audioElement.addEventListener('loadedmetadata', () => {
        const dur = audioElement.duration;
        if (isFinite(dur) && dur > 0) {
            document.getElementById('audioDuration').textContent = formatTime(dur);
            document.getElementById('audioSeekBar').max = Math.floor(dur) || 100;
        } else {
            document.getElementById('audioDuration').textContent = '∞';
        }
    });
    
    audioElement.addEventListener('timeupdate', () => {
        if (!audioElement) return;
        document.getElementById('audioCurrentTime').textContent = formatTime(audioElement.currentTime);
        const dur = audioElement.duration;
        if (dur && isFinite(dur) && dur > 0) {
            const pct = (audioElement.currentTime / dur) * 100;
            document.getElementById('audioSeekBar').value = pct;
        }
    });
    
    audioElement.addEventListener('canplay', () => {
        console.log('[Audio] Can play now');
        audioElement.play().catch(e => console.log('[Audio] Autoplay blocked:', e));
    });
    
    audioElement.addEventListener('ended', () => {
        document.getElementById('audioPlayPauseBtn').textContent = '▶';
    });
    
    audioElement.addEventListener('play', () => {
        document.getElementById('audioPlayPauseBtn').textContent = '⏸';
        if (isHost) socket.emit('audio_command', { cmd: 'play' });
    });
    
    audioElement.addEventListener('pause', () => {
        document.getElementById('audioPlayPauseBtn').textContent = '▶';
        if (isHost) socket.emit('audio_command', { cmd: 'pause' });
    });
    
    audioElement.addEventListener('error', (e) => {
        console.error('[Audio] Error:', e);
        const err = audioElement.error;
        let msg = '❌ Audio stream failed';
        if (err) {
            switch(err.code) {
                case MediaError.MEDIA_ERR_ABORTED: msg = 'Playback aborted'; break;
                case MediaError.MEDIA_ERR_NETWORK: msg = 'Network error'; break;
                case MediaError.MEDIA_ERR_DECODE: msg = 'Decode error'; break;
                case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED: msg = 'Format not supported'; break;
            }
        }
        // Try reloading once
        if (!audioElement._retried) {
            audioElement._retried = true;
            console.log('[Audio] Retrying...');
            setTimeout(() => {
                audioElement.load();
                audioElement.play().catch(() => {});
            }, 1000);
        } else {
            document.getElementById('audioLoading').textContent = msg;
            document.getElementById('audioLoading').classList.add('visible');
            showToast(msg);
        }
    });
    
    // Initial play attempt
    audioElement.play().catch(e => {
        console.log('[Audio] Initial play deferred:', e.message);
    });
}

function audioTogglePlay() {
    if (!audioElement) return;
    if (audioElement.paused) {
        audioElement.play();
        socket.emit('audio_command', { cmd: 'play' });
    } else {
        audioElement.pause();
        socket.emit('audio_command', { cmd: 'pause' });
    }
}

function audioSkip(seconds) {
    if (!audioElement) return;
    const newTime = Math.max(0, audioElement.currentTime + seconds);
    audioElement.currentTime = newTime;
    socket.emit('audio_command', { cmd: 'seek', value: newTime });
}

function audioSeekTo(value) {
    if (!audioElement || !audioElement.duration) return;
    const newTime = (value / 100) * audioElement.duration;
    audioElement.currentTime = newTime;
    socket.emit('audio_command', { cmd: 'seek', value: newTime });
}

function startAudioSyncBroadcaster() {
    if (audioSyncInterval) clearInterval(audioSyncInterval);
    audioSyncInterval = setInterval(() => {
        if (!audioElement || !isAudioMode) return;
        // Only broadcast if actually playing (not paused)
        const currentTime = audioElement.currentTime || 0;
        const playerState = audioElement.paused ? 2 : 1;
        const playbackRate = audioElement.playbackRate || 1;
        
        socket.emit('audio_sync', {
            currentTime: currentTime,
            playerState: playerState,
            playbackRate: playbackRate,
            streamId: audioStreamId
        });
    }, SYNC_INTERVAL);
}

function startAudioSyncReceiver() {}

// ========================
// Sync: Host broadcasts time
// ========================
function startSyncBroadcaster() {
    if (syncInterval) clearInterval(syncInterval);
    syncInterval = setInterval(() => {
        if (!ytPlayer || !isYouTubeActive) return;
        try {
            const current = ytPlayer.getCurrentTime();
            const state = ytPlayer.getPlayerState();
            const rate = ytPlayer.getPlaybackRate ? ytPlayer.getPlaybackRate() : 1;
            socket.emit('yt_sync', {
                currentTime: current,
                playerState: state,
                playbackRate: rate,
            });
        } catch (e) {}
    }, SYNC_INTERVAL);
}

function stopSyncBroadcaster() {
    if (syncInterval) {
        clearInterval(syncInterval);
        syncInterval = null;
    }
}

function startSyncReceiver() {}

function stopSyncReceiver() {}

function autoCorrectSync(hostTime, hostState) {
    if (!ytPlayer || !isYouTubeActive) return false;
    if (isHost) return false;

    const now = Date.now();
    if (now - lastCorrectionTime < SYNC_CORRECT_COOLDOWN) return false;
    if (isSeeking) return false;

    try {
        const clientTime = ytPlayer.getCurrentTime();
        const clientState = ytPlayer.getPlayerState();
        const drift = hostTime - clientTime;
        syncDriftDisplay = drift;

        const badge = document.getElementById('viewerSyncBadge');
        const absDrift = Math.abs(drift);

        if (absDrift > 1.0) {
            badge.classList.add('active');
            badge.textContent = `🔄 ${drift > 0 ? 'Catching up' : 'Rewinding'} (${drift.toFixed(1)}s off)`;
        } else {
            badge.classList.remove('active');
        }

        if (absDrift <= SYNC_THRESHOLD) return false;

        if (hostState === 2 && absDrift < 5) {
            if (clientState === 1) {
                ytPlayer.pauseVideo();
            }
            return false;
        }

        console.log(`Auto-sync: Drift=${drift.toFixed(2)}s, Correcting to ${hostTime.toFixed(2)}s`);
        ytPlayer.seekTo(hostTime, true);
        lastCorrectionTime = now;

        if (hostState === 1 && clientState !== 1) {
            ytPlayer.playVideo();
        } else if (hostState === 2 && clientState !== 2) {
            ytPlayer.pauseVideo();
        }

        try {
            if (hostPlaybackRate && ytPlayer.getPlaybackRate) {
                const currentRate = ytPlayer.getPlaybackRate();
                if (Math.abs(currentRate - hostPlaybackRate) > 0.01) {
                    ytPlayer.setPlaybackRate(hostPlaybackRate);
                }
            }
        } catch(e) {}

        showToast(`🔄 Synced: ${drift > 0 ? 'ahead by' : 'behind by'} ${absDrift.toFixed(1)}s`);
        return true;
    } catch (e) {
        console.log('Sync check failed:', e);
        return false;
    }
}

// ========================
// Adaptive Force Sync
// ========================
async function hostForceSyncAll() {
    if (!isHost) return;
    // Handle audio mode force sync
    if (isAudioMode && audioElement) {
        const hostTime = audioElement.currentTime;
        const hostState = audioElement.paused ? 2 : 1;
        const hostRate = audioElement.playbackRate || 1;
        
        socket.emit('audio_sync', {
            currentTime: hostTime,
            playerState: hostState,
            playbackRate: hostRate,
            streamId: audioStreamId
        });
        
        showToast('🔄 Audio sync broadcast to all clients');
        return;
    }

    if (!ytPlayer || !isYouTubeActive) return;

    const hostTime = ytPlayer.getCurrentTime();
    const hostState = ytPlayer.getPlayerState();
    const hostRate = ytPlayer.getPlaybackRate ? ytPlayer.getPlaybackRate() : 1;
    const wasPlaying = (hostState === 1);

    await measureClientLatencies();

    const rttValues = Object.values(clientLatencies);
    const maxRtt = rttValues.length > 0 ? Math.max(...rttValues) : 200;
    const seekWaitMs = Math.max(400, maxRtt * 2.5);

    if (wasPlaying) {
        ytPlayer.pauseVideo();
    }

    socket.emit('prepare_sync', {
        targetTime: hostTime,
        playbackRate: hostRate,
        hostState: hostState
    });

    showToast(`🔄 Force syncing... (maxRTT: ${maxRtt.toFixed(0)}ms)`);

    await Promise.race([
        waitForClientAcks(seekWaitMs),
        new Promise(r => setTimeout(r, seekWaitMs + 500))
    ]);

    const executeAt = Date.now() + 50;
    socket.emit('execute_sync', {
        executeAt: executeAt,
        hostState: hostState,
        playbackRate: hostRate,
        targetTime: hostTime
    });

    const localDelay = executeAt - Date.now();
    if (localDelay > 0 && wasPlaying) {
        await new Promise(r => setTimeout(r, localDelay));
        ytPlayer.seekTo(hostTime, true);
        await new Promise(r => setTimeout(r, 80));
        ytPlayer.playVideo();
    } else if (wasPlaying) {
        ytPlayer.seekTo(hostTime, true);
        setTimeout(() => ytPlayer.playVideo(), 80);
    } else {
        ytPlayer.seekTo(hostTime, true);
    }

    showToast('✅ Force sync complete');
}

function measureClientLatencies() {
    return new Promise((resolve) => {
        const testId = Date.now() + '_' + Math.random();
        const sentAt = Date.now();
        let responded = false;

        const handler = (data) => {
            if (data.id === testId) {
                const rtt = Date.now() - sentAt;
                clientLatencies[data.sid || 'unknown'] = rtt;
                responded = true;
            }
        };

        socket.on('pong_test', handler);
        socket.emit('ping_test', { id: testId, sentAt });

        setTimeout(() => {
            socket.off('pong_test', handler);
            if (!responded) {
                clientLatencies['default'] = 200;
            }
            resolve();
        }, 1000);
    });
}

function waitForClientAcks(timeoutMs) {
    return new Promise((resolve) => {
        let ackCount = 0;
        const ackHandler = (data) => {
            ackCount++;
            if (ackCount >= 1) {
                socket.off('sync_ready_ack', ackHandler);
                resolve(true);
            }
        };
        socket.on('sync_ready_ack', ackHandler);
        setTimeout(() => {
            socket.off('sync_ready_ack', ackHandler);
            resolve(ackCount > 0);
        }, timeoutMs);
    });
}

// ========================
// Socket.IO Setup
// ========================
function initSocket() {
    socket = io();

    socket.on('connect', () => {
        mySid = socket.id;
        document.getElementById('connDot').style.background = '#4caf50';
        document.getElementById('myIdBadge').textContent = socket.id.substring(0, 8) + '...';
        showToast('Connected to server');
    });

    socket.on('disconnect', () => {
        document.getElementById('connDot').style.background = '#666';
        showToast('Disconnected from server');
    });

    socket.on('host_changed', (data) => {
        updateHostDisplay(data.host_sid);
        if (data.url !== undefined) {
            loadUrl(data.url);
        }
        if (isHost && data.host_sid && data.host_sid !== mySid) {
            releaseLocalHost();
        }
    });

    socket.on('url_update', (data) => {
        loadUrl(data.url);
        document.getElementById('statusText').textContent = '📺 Live - URL pushed by host';
        showToast('New URL received from host');
    });

    socket.on('clients_update', (data) => {
        document.getElementById('clientCountDisplay').textContent = data.count;
        renderClients(data.clients);
    });

    socket.on('host_released', () => {
        if (isHost) releaseLocalHost();
        updateHostDisplay(null);
    });

    socket.on('you_are_host', () => {
        isHost = true;
        document.getElementById('hostBtn').textContent = '👑 Release Host';
        document.getElementById('hostBtn').classList.add('active');
        document.getElementById('hostSection').classList.remove('hidden');
        updateHostDisplay(mySid);
        showToast('You are now the host!');
        if (isYouTubeActive && ytPlayer) {
            document.getElementById('ytControls').classList.add('visible');
            startSeekBarUpdater();
            startSyncBroadcaster();
        }
    });

    socket.on('host_error', (data) => {
        showToast(data.message || 'Error becoming host');
    });

    // YouTube commands from host
    socket.on('yt_command', (data) => {
        if (isHost) return;
        if (!ytPlayer || !isYouTubeActive) return;
        const cmd = data.cmd;
        const value = data.value;
        switch (cmd) {
            case 'play': ytPlayer.playVideo(); break;
            case 'pause': ytPlayer.pauseVideo(); break;
            case 'seek': ytPlayer.seekTo(value, true); break;
            case 'set_volume': ytPlayer.setVolume(value); break;
            case 'mute': ytPlayer.mute(); break;
            case 'unmute': ytPlayer.unMute(); break;
            case 'load': loadYouTubeVideo(value); break;
        }
    });

    // YouTube sync from host
    socket.on('yt_sync', (data) => {
        if (isHost) return;
        hostCurrentTime = data.currentTime || 0;
        hostPlayerState = data.playerState || 1;
        hostPlaybackRate = data.playbackRate || 1;
        autoCorrectSync(hostCurrentTime, hostPlayerState);
    });

    // RTT ping/pong
    socket.on('ping_test', (data) => {
        socket.emit('pong_test', { id: data.id, sid: mySid });
    });

    // Audio stream events
    socket.on('audio_stream_ready', (data) => {
        console.log('Audio stream ready:', data);
    
        // Use the server proxy URL instead of raw YouTube CDN URL
        const proxyUrl = `/audio/stream/${data.videoId}`;
    
        showToast(`🎵 Audio: "${data.title}"`);
        initAudioPlayer(proxyUrl, data.title);
    });

    socket.on('audio_stream_error', (data) => {
        console.error('Audio stream error:', data);
        document.getElementById('audioLoading').textContent = '❌ ' + (data.message || 'Failed to extract audio');
        document.getElementById('audioLoading').classList.add('visible');
        showToast('Audio extraction failed: ' + (data.message || 'unknown error'));
    });

    socket.on('audio_command', (data) => {
        if (isHost || !audioElement) return;
        switch (data.cmd) {
            case 'play': audioElement.play(); break;
            case 'pause': audioElement.pause(); break;
            case 'seek': audioElement.currentTime = data.value; break;
        }
    });

    socket.on('audio_sync', (data) => {
        if (isHost || !audioElement || !isAudioMode) return;
    
        const hostTime = data.currentTime || 0;
        const hostState = data.playerState || 2;
        const clientTime = audioElement.currentTime || 0;
        const drift = hostTime - clientTime;
    
        // Sync badge update
        const badge = document.getElementById('viewerSyncBadge');
        if (Math.abs(drift) > 1.0) {
            badge.classList.add('active');
            badge.textContent = `🔄 ${drift > 0 ? 'Catching up' : 'Rewinding'} (${drift.toFixed(1)}s off)`;
        } else {
            badge.classList.remove('active');
        }
    
        if (Math.abs(drift) > SYNC_THRESHOLD) {
            console.log(`[Audio Sync] Drift: ${drift.toFixed(2)}s, correcting to ${hostTime.toFixed(2)}s`);
            audioElement.currentTime = hostTime;
        }
    
        // Sync play/pause state
        if (hostState === 1 && audioElement.paused) {
            audioElement.play().catch(e => {});
        } else if (hostState === 2 && !audioElement.paused) {
            audioElement.pause();
        }
    
        // Sync playback rate
        if (data.playbackRate && data.playbackRate !== audioElement.playbackRate) {
            audioElement.playbackRate = data.playbackRate;
        }
    });

    // Client-side prepare_sync handler
    socket.on('prepare_sync', (data) => {
        if (isHost) return;
        if (!ytPlayer || !isYouTubeActive) return;

        const targetTime = data.targetTime || 0;
        const playbackRate = data.playbackRate || 1;

        const badge = document.getElementById('viewerSyncBadge');
        badge.classList.add('active');
        badge.textContent = '🔄 Preparing sync...';

        ytPlayer.pauseVideo();
        ytPlayer.seekTo(targetTime, true);

        const checkSeek = setInterval(() => {
            try {
                const current = ytPlayer.getCurrentTime();
                if (Math.abs(current - targetTime) < 1.0) {
                    clearInterval(checkSeek);
                    socket.emit('sync_ready_ack', { sid: mySid });
                    console.log(`[Client] Seek confirmed at ${current.toFixed(2)}s`);
                }
            } catch(e) {}
        }, 50);

        setTimeout(() => {
            clearInterval(checkSeek);
            socket.emit('sync_ready_ack', { sid: mySid });
        }, 2000);
    });

    // Client-side execute_sync handler
    socket.on('execute_sync', (data) => {
        if (isHost) return;
        if (!ytPlayer || !isYouTubeActive) return;

        const executeAt = data.executeAt || 0;
        const hostState = data.hostState || 1;
        const playbackRate = data.playbackRate || 1;

        const now = Date.now();
        let delay = executeAt - now;
        if (delay < 0) delay = 0;

        console.log(`[Client] Scheduling play in ${delay}ms`);

        const badge = document.getElementById('viewerSyncBadge');
        badge.textContent = `⏱ Playing in ${(delay / 1000).toFixed(1)}s...`;

        try {
            if (playbackRate && ytPlayer.setPlaybackRate) {
                ytPlayer.setPlaybackRate(playbackRate);
            }
        } catch(e) {}

        setTimeout(() => {
            if (hostState === 1) {
                ytPlayer.playVideo();
                badge.textContent = '✅ Synced!';
                showToast('✅ Force synced to host');
            } else {
                badge.textContent = '✅ Synced (paused)';
                showToast('✅ Force synced (paused)');
            }
            setTimeout(() => {
                badge.classList.remove('active');
            }, 2000);
        }, delay);
    });
}

// ========================
// Core Functions
// ========================
function toggleHost() {
    if (isHost) {
        socket.emit('release_host');
    } else {
        socket.emit('claim_host');
    }
}

function releaseLocalHost() {
    isHost = false;
    document.getElementById('hostBtn').textContent = '👑 Become Host';
    document.getElementById('hostBtn').classList.remove('active');
    document.getElementById('hostSection').classList.add('hidden');
    document.getElementById('ytControls').classList.remove('visible');
    document.getElementById('viewerSyncBadge').classList.remove('active');
    if (seekBarInterval) {
        clearInterval(seekBarInterval);
        seekBarInterval = null;
    }
    stopSyncBroadcaster();
    if (isYouTubeActive && ytPlayer) {
        startSyncReceiver();
    }
}

function sendUrl() {
    const input = document.getElementById('urlInput');
    const url = input.value.trim();
    if (!url) {
        showToast('Please enter a URL');
        return;
    }
    let finalUrl = url;
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
        finalUrl = 'https://' + url;
    }
    socket.emit('send_url', { url: finalUrl });
    document.getElementById('broadcastingUrl').textContent = finalUrl;
    loadUrl(finalUrl);
    input.value = '';
    showToast('URL sent to all clients');
}

function extractVideoId(url) {
    if (!url) return null;
    const patterns = [
        /(?:youtube\.com\/watch\?v=|youtube\.com\/watch\?.*&v=)([^&\n?#]+)/,
        /youtu\.be\/([^?&\n#]+)/,
        /youtube\.com\/embed\/([^?&\n#]+)/,
        /youtube\.com\/v\/([^?&\n#]+)/,
        /youtube\.com\/e\/([^?&\n#]+)/,
        /youtube\.com\/shorts\/([^?&\n#]+)/,
        /youtube\.com\/live\/([^?&\n#]+)/,
        /youtube\.com\/watch\/([^?&\n#]+)/
    ];
    for (let pattern of patterns) {
        const match = url.match(pattern);
        if (match && match[1]) {
            return match[1];
        }
    }
    return null;
}

function loadUrl(url) {
    currentRawUrl = url;

    document.getElementById('placeholder').style.display = 'none';
    document.getElementById('ytPlayerContainer').style.display = 'none';
    document.getElementById('genericFrame').style.display = 'none';
    document.getElementById('restrictedMsg').classList.remove('visible');
    document.getElementById('audioPlayerContainer').classList.remove('visible');
    document.getElementById('viewerSyncBadge').classList.remove('active');

    if (!url) {
        document.getElementById('placeholder').style.display = 'flex';
        document.getElementById('statusText').textContent = 'Waiting for host to send a URL...';
        return;
    }

    const videoId = extractVideoId(url);
    if (videoId) {
        loadYouTubeVideo(videoId);
        document.getElementById('broadcastingUrl').textContent = url;
        return;
    }

    document.getElementById('genericFrame').src = url;
    document.getElementById('genericFrame').style.display = 'block';
    document.getElementById('statusText').textContent = '📺 Live - URL pushed by host';
    document.getElementById('broadcastingUrl').textContent = url;
}

function loadYouTubeVideo(videoId) {
    ytVideoId = videoId;

    const container = document.getElementById('ytPlayerContainer');
    const restricted = document.getElementById('restrictedMsg');
    const generic = document.getElementById('genericFrame');
    const audioContainer = document.getElementById('audioPlayerContainer');

    restricted.classList.remove('visible');
    generic.style.display = 'none';
    audioContainer.classList.remove('visible');

    if (!ytReady) {
        pendingVideoId = videoId;
        container.style.display = 'block';
        return;
    }

    if (ytPlayer) {
        container.style.display = 'block';
        ytPlayer.loadVideoById(videoId);
        isYouTubeActive = true;
        document.getElementById('statusText').textContent = '▶ YouTube video loaded';

        if (isHost) {
            document.getElementById('ytControls').classList.add('visible');
            startSeekBarUpdater();
            startSyncBroadcaster();
        } else {
            startSyncReceiver();
        }
    } else {
        container.style.display = 'block';
        initYTPlayer(videoId);
        document.getElementById('statusText').textContent = '▶ YouTube video loading...';
    }
}

// ========================
// YouTube Host Controls
// ========================
function ytPlay() {
    if (!ytPlayer) return;
    ytPlayer.playVideo();
    socket.emit('yt_command', { cmd: 'play' });
}

function ytPause() {
    if (!ytPlayer) return;
    ytPlayer.pauseVideo();
    socket.emit('yt_command', { cmd: 'pause' });
}

function ytSeek(seconds) {
    if (!ytPlayer) return;
    const current = ytPlayer.getCurrentTime();
    const newTime = Math.max(0, current + seconds);
    ytPlayer.seekTo(newTime, true);
    socket.emit('yt_command', { cmd: 'seek', value: newTime });
}

function ytSeekTo(value) {
    if (!ytPlayer || isSeeking) return;
    isSeeking = true;
    const duration = ytPlayer.getDuration();
    const newTime = (value / 100) * duration;
    ytPlayer.seekTo(newTime, true);
    socket.emit('yt_command', { cmd: 'seek', value: newTime });
    setTimeout(() => { isSeeking = false; }, 200);
}

function ytSetVolume(value) {
    if (!ytPlayer) return;
    const vol = parseInt(value);
    ytPlayer.setVolume(vol);
    document.getElementById('ytVolDisplay').textContent = vol;
    socket.emit('yt_command', { cmd: 'set_volume', value: vol });
}

function ytToggleMute() {
    if (!ytPlayer) return;
    if (ytPlayer.isMuted()) {
        ytPlayer.unMute();
        socket.emit('yt_command', { cmd: 'unmute' });
    } else {
        ytPlayer.mute();
        socket.emit('yt_command', { cmd: 'mute' });
    }
}

// ========================
// Seek Bar & UI Helpers
// ========================
function startSeekBarUpdater() {
    if (seekBarInterval) clearInterval(seekBarInterval);
    seekBarInterval = setInterval(() => {
        if (!ytPlayer || !isYouTubeActive) {
            clearInterval(seekBarInterval);
            seekBarInterval = null;
            return;
        }
        try {
            const current = ytPlayer.getCurrentTime();
            const duration = ytPlayer.getDuration();
            if (duration > 0) {
                const pct = (current / duration) * 100;
                document.getElementById('ytSeekBar').value = pct;
            }
            document.getElementById('ytTimeDisplay').textContent =
                formatTime(current) + ' / ' + formatTime(duration);
        } catch (e) {}
    }, 500);
}

function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
}

function updateHostDisplay(hostSid) {
    const display = document.getElementById('currentHostDisplay');
    if (hostSid) {
        display.textContent = hostSid.substring(0, 8) + '...';
        display.style.color = '#00d2ff';
    } else {
        display.textContent = 'None';
        display.style.color = '#888';
    }
}

function renderClients(clients) {
    const container = document.getElementById('clientsContainer');
    if (!clients || clients.length === 0) {
        container.innerHTML = '<span class="no-clients">No other clients connected</span>';
        return;
    }
    let html = '';
    clients.forEach(c => {
        if (c.sid !== mySid) {
            const shortSid = c.sid.substring(0, 8) + '...';
            html += `<div class="client-item"><span class="dot"></span> ${c.hostname || 'Unknown'} (${c.ip || '?'}) <span style="color:#555;font-size:0.75rem;">[${shortSid}]</span></div>`;
        }
    });
    if (!html) html = '<span class="no-clients">No other clients connected</span>';
    container.innerHTML = html;
}

let toastTimeout;
function showToast(message) {
    const el = document.getElementById('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.remove('show'), 2500);
}

// ========================
// Initialize
// ========================
document.addEventListener('DOMContentLoaded', function() {
    initSocket();

    document.getElementById('urlInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') sendUrl();
    });
});