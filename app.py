#!/usr/bin/env python3
"""
LAN URL Controller with Audio Streaming Fallback
- Original functionality preserved
- NEW: When YouTube videos are embed-restricted, server extracts raw audio
  using yt-dlp and streams it to all clients via HTTP
- Audio sync works identically to YouTube sync
- FIXED: yt-dlp now uses --no-download to extract stream URLs without
  writing any files to disk (no Windows file-locking errors)

Dependencies: pip install flask flask-socketio yt-dlp
"""

import socket
import os
import json
import threading
import subprocess
import time
import re
from flask import Flask, render_template, request, Response, send_file
from flask_socketio import SocketIO, emit
from flask import Flask, render_template, request, Response, send_file, redirect

app = Flask(__name__)
app.config['SECRET_KEY'] = 'lan-url-controller-secret-key'
socketio = SocketIO(app, cors_allowed_origins="*")

# --- State ---
current_host = None       # sid of the current host
current_url = ""          # the current URL being broadcast
connected_clients = {}    # sid -> {"hostname": str, "ip": str}

# --- Audio Stream Cache ---
# Maps video_id -> {stream_url, title, duration, expires_at}
audio_stream_cache = {}
CACHE_TTL = 3600  # 1 hour


# --- Helper Functions ---
def get_local_ip():
    """Get the LAN IP address of this machine."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.254.254.254', 1))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip


def sanitize_url(url):
    """Basic URL sanitization."""
    if not url:
        return ""
    url = url.strip()
    if not url.startswith(('http://', 'https://')):
        url = 'https://' + url
    if url.lower().startswith(('javascript:', 'data:', 'file:')):
        return ""
    return url


def extract_video_id(url):
    """Extract YouTube video ID from various URL formats."""
    if not url:
        return None
    patterns = [
        r'(?:youtube\.com\/watch\?v=|youtube\.com\/watch\?.*&v=)([^&\n?#]+)',
        r'youtu\.be\/([^?&\n#]+)',
        r'youtube\.com\/embed\/([^?&\n#]+)',
        r'youtube\.com\/v\/([^?&\n#]+)',
        r'youtube\.com\/e\/([^?&\n#]+)',
        r'youtube\.com\/shorts\/([^?&\n#]+)',
        r'youtube\.com\/live\/([^?&\n#]+)',
    ]
    for pattern in patterns:
        match = re.search(pattern, url)
        if match and match.group(1):
            return match.group(1)
    return None


# ================================================================
# AUDIO EXTRACTION USING yt-dlp (FIXED — no file writing)
# ================================================================

def extract_audio_info(video_id):
    """
    Use yt-dlp to extract audio stream URL.
    Uses --no-download and lets yt-dlp pick any available format.
    """
    # Check cache first
    if video_id in audio_stream_cache:
        cached = audio_stream_cache[video_id]
        if time.time() < cached['expires_at']:
            print(f"[Audio Cache] HIT for video {video_id}")
            return cached

    print(f"[Audio Extract] Fetching audio info for video {video_id}")

    try:
        # Simply get the best audio - no format restrictions
        cmd = [
            'yt-dlp',
            '--no-playlist',
            '--no-warnings',
            '--no-download',
            '-f', 'bestaudio',
            '--print-json',
            f'https://www.youtube.com/watch?v={video_id}'
        ]

        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=30
        )

        if result.returncode != 0:
            print(f"[Audio Extract] Failed: {result.stderr[:300]}")
            return None

        info = json.loads(result.stdout)
        
        # Get the stream URL
        stream_url = info.get('url')
        if not stream_url:
            print(f"[Audio Extract] No URL in response")
            return None

        title = info.get('title', 'Unknown Title')
        duration = info.get('duration', 0)

        result_data = {
            'video_id': video_id,
            'stream_url': stream_url,
            'title': title,
            'duration': duration,
            'expires_at': time.time() + CACHE_TTL
        }

        # Cache it
        audio_stream_cache[video_id] = result_data

        print(f"[Audio Extract] Success: '{title}' ({duration}s)")
        return result_data

    except subprocess.TimeoutExpired:
        print(f"[Audio Extract] Timeout for video {video_id}")
        return None
    except json.JSONDecodeError as e:
        print(f"[Audio Extract] JSON parse error: {e}")
        return None
    except FileNotFoundError:
        print("[Audio Extract] yt-dlp not found")
        return None
    except Exception as e:
        print(f"[Audio Extract] Error: {e}")
        return None


def extract_audio_info_fallback(video_id):
    """Fallback method: try different format options."""
    print(f"[Audio Extract Fallback] Trying alternative extraction for {video_id}")
    
    try:
        # Try with bestaudio only, no format restriction
        cmd = [
            'yt-dlp',
            '--no-playlist',
            '--no-warnings',
            '--no-download',
            '-f', 'bestaudio',
            '--print-json',
            f'https://www.youtube.com/watch?v={video_id}'
        ]
        
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        
        if result.returncode != 0:
            print(f"[Audio Extract Fallback] Failed: {result.stderr[:300]}")
            return None
        
        info = json.loads(result.stdout)
        stream_url = info.get('url')
        
        if not stream_url:
            return None
        
        result_data = {
            'video_id': video_id,
            'stream_url': stream_url,
            'title': info.get('title', 'Unknown'),
            'duration': info.get('duration', 0),
            'expires_at': time.time() + CACHE_TTL
        }
        
        audio_stream_cache[video_id] = result_data
        print(f"[Audio Extract Fallback] Success via fallback")
        return result_data
        
    except Exception as e:
        print(f"[Audio Extract Fallback] Error: {e}")
        return None


def extract_audio_async(video_id, sid=None):
    """
    Run audio extraction in a background thread and emit result via SocketIO.
    """
    def _extract():
        result = extract_audio_info(video_id)
        if result:
            # Notify all clients about the stream
            socketio.emit('audio_stream_ready', {
                'videoId': video_id,
                'streamUrl': result['stream_url'],
                'title': result['title'],
                'duration': result['duration'],
                'localIp': get_local_ip()
            })
        else:
            socketio.emit('audio_stream_error', {
                'videoId': video_id,
                'message': 'Failed to extract audio. Is yt-dlp installed?'
            })

    thread = threading.Thread(target=_extract, daemon=True)
    thread.start()


# ================================================================
# PROXY STREAM ENDPOINT (optional — for CORS/SSL issues)
# ================================================================

@app.route('/audio/stream/<video_id>')
def proxy_audio_stream(video_id):
    """
    Proxy the audio stream through our server.
    Fetches the raw audio from YouTube CDN and streams it to the browser
    with proper CORS headers and content type.
    """
    result = extract_audio_info(video_id)
    if not result or not result.get('stream_url'):
        return {'error': 'Audio stream not available'}, 404
    
    stream_url = result['stream_url']
    print(f"[Audio Proxy] Streaming video {video_id}")
    
    def generate():
        try:
            import requests
            headers = {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': '*/*',
                'Referer': 'https://www.youtube.com/',
                'Origin': 'https://www.youtube.com',
            }
            
            # Stream the remote file in chunks
            with requests.get(stream_url, headers=headers, stream=True, timeout=60) as r:
                r.raise_for_status()
                for chunk in r.iter_content(chunk_size=65536):
                    if chunk:
                        yield chunk
        except Exception as e:
            print(f"[Audio Proxy] Streaming error: {e}")
            yield b''
    
    # Try to get content type from the upstream URL
    content_type = 'audio/webm'  # default for opus audio
    try:
        import requests
        head = requests.head(stream_url, timeout=5, headers={
            'User-Agent': 'Mozilla/5.0',
            'Referer': 'https://www.youtube.com/',
        })
        content_type = head.headers.get('Content-Type', 'audio/webm')
    except:
        pass
    
    return Response(
        generate(),
        mimetype=content_type,
        headers={
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Access-Control-Allow-Origin': '*',
            'Accept-Ranges': 'bytes',
            'Content-Disposition': 'inline',
        }
    )


# --- Flask Routes ---
@app.route('/')
def index():
    return render_template('index.html')


# --- SocketIO Events ---
@socketio.on('connect')
def handle_connect():
    sid = request.sid
    ip = request.remote_addr or '0.0.0.0'
    connected_clients[sid] = {
        'hostname': socket.gethostname(),
        'ip': ip,
    }
    _broadcast_clients()

    global current_host, current_url
    socketio.emit('host_changed', {
        'host_sid': current_host,
        'url': current_url,
    }, to=sid)


@socketio.on('disconnect')
def handle_disconnect():
    sid = request.sid
    global current_host
    if sid in connected_clients:
        del connected_clients[sid]
    if current_host == sid:
        current_host = None
        socketio.emit('host_released')
    _broadcast_clients()


@socketio.on('claim_host')
def handle_claim_host():
    sid = request.sid
    global current_host
    if current_host is not None and current_host != sid:
        socketio.emit('host_error', {
            'message': 'Another client is already the host. They must release it first.'
        }, to=sid)
        return
    current_host = sid
    socketio.emit('you_are_host', to=sid)
    _broadcast_clients()
    socketio.emit('host_changed', {
        'host_sid': current_host,
        'url': current_url,
    })


@socketio.on('release_host')
def handle_release_host():
    sid = request.sid
    global current_host
    if current_host == sid:
        current_host = None
        socketio.emit('host_released')
        socketio.emit('host_changed', {'host_sid': None, 'url': current_url})
        _broadcast_clients()


@socketio.on('send_url')
def handle_send_url(data):
    sid = request.sid
    global current_host, current_url
    if current_host != sid:
        socketio.emit('host_error', {
            'message': 'You are not the current host.'
        }, to=sid)
        return
    url = sanitize_url(data.get('url', ''))
    if not url:
        socketio.emit('host_error', {
            'message': 'Invalid URL provided.'
        }, to=sid)
        return
    current_url = url
    socketio.emit('url_update', {'url': current_url})


# --- YouTube Remote Control & Sync Events ---
@socketio.on('yt_command')
def handle_yt_command(data):
    """Relay YouTube player commands from host to all clients."""
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    cmd = data.get('cmd')
    value = data.get('value')
    socketio.emit('yt_command', {
        'cmd': cmd,
        'value': value,
    }, skip_sid=sid)


@socketio.on('yt_sync')
def handle_yt_sync(data):
    """
    Host periodically broadcasts its current playback time.
    Clients use this to auto-correct their position.
    """
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    socketio.emit('yt_sync', {
        'currentTime': data.get('currentTime', 0),
        'playerState': data.get('playerState', 2),
        'playbackRate': data.get('playbackRate', 1),
    }, skip_sid=sid)


# ================================================================
# AUDIO STREAMING EVENTS (NEW)
# ================================================================

@socketio.on('request_audio_stream')
def handle_request_audio_stream(data):
    """
    Client requests audio extraction for a YouTube video.
    This is called when the IFrame API reports embed restriction (error 101/150).
    Server extracts audio in background and emits 'audio_stream_ready' when done.
    """
    video_id = data.get('videoId', '')
    sid = request.sid

    if not video_id:
        socketio.emit('audio_stream_error', {
            'videoId': video_id,
            'message': 'No video ID provided'
        }, to=sid)
        return

    print(f"[Audio Stream] Request received for video {video_id} from {sid}")

    # Check cache first
    if video_id in audio_stream_cache:
        cached = audio_stream_cache[video_id]
        if time.time() < cached['expires_at']:
            print(f"[Audio Stream] Using cached stream for {video_id}")
            socketio.emit('audio_stream_ready', {
                'videoId': video_id,
                'streamUrl': cached['stream_url'],
                'title': cached['title'],
                'duration': cached['duration'],
                'localIp': get_local_ip()
            }, to=sid)
            return

    # Extract async
    extract_audio_async(video_id, sid)


@socketio.on('audio_command')
def handle_audio_command(data):
    """
    Relay audio player commands from host to all clients.
    Same pattern as yt_command.
    """
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    cmd = data.get('cmd')
    value = data.get('value')
    socketio.emit('audio_command', {
        'cmd': cmd,
        'value': value,
    }, skip_sid=sid)


@socketio.on('audio_sync')
def handle_audio_sync(data):
    """
    Host periodically broadcasts its audio playback time.
    Clients auto-correct their position just like YouTube sync.
    """
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    socketio.emit('audio_sync', {
        'currentTime': data.get('currentTime', 0),
        'playerState': data.get('playerState', 2),
        'playbackRate': data.get('playbackRate', 1),
        'streamId': data.get('streamId', ''),
    }, skip_sid=sid)


# ============================================================
# ADAPTIVE RTT-BASED FORCE SYNC EVENTS
# ============================================================

@socketio.on('ping_test')
def handle_ping_test(data):
    """Host pings all clients to measure round-trip time."""
    sid = request.sid
    test_id = data.get('id', '')
    sent_at = data.get('sentAt', 0)

    socketio.emit('pong_test', {
        'id': test_id,
        'sentAt': sent_at,
        'sid': sid
    }, to=sid)


@socketio.on('prepare_sync')
def handle_prepare_sync(data):
    """Step 1 of adaptive force sync: Host tells viewers to pause and seek."""
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    target_time = data.get('targetTime', 0)
    playback_rate = data.get('playbackRate', 1)
    host_state = data.get('hostState', 1)

    print(f"[Adaptive Sync] Host {sid} preparing sync: time={target_time}, state={host_state}")

    socketio.emit('prepare_sync', {
        'targetTime': target_time,
        'playbackRate': playback_rate,
        'hostState': host_state
    }, skip_sid=sid)


@socketio.on('execute_sync')
def handle_execute_sync(data):
    """Step 2 of adaptive force sync: Host broadcasts future timestamp for play."""
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    execute_at = data.get('executeAt', 0)
    host_state = data.get('hostState', 1)
    playback_rate = data.get('playbackRate', 1)
    target_time = data.get('targetTime', 0)

    print(f"[Adaptive Sync] Host {sid} executing sync at timestamp {execute_at}")

    socketio.emit('execute_sync', {
        'executeAt': execute_at,
        'hostState': host_state,
        'playbackRate': playback_rate,
        'targetTime': target_time
    }, skip_sid=sid)


@socketio.on('sync_ready_ack')
def handle_sync_ready_ack(data):
    """Client confirms seek complete — relay to host."""
    sid = request.sid
    global current_host

    if current_host:
        socketio.emit('sync_ready_ack', {
            'sid': sid
        }, to=current_host)


# ============================================================
# LEGACY FORCE SYNC
# ============================================================

@socketio.on('force_sync')
def handle_force_sync(data):
    """Legacy Force Sync (backward compatibility)."""
    sid = request.sid
    global current_host
    if current_host != sid:
        return

    host_time = data.get('currentTime', 0)
    host_state = data.get('playerState', 1)

    print(f"[Legacy Force Sync] Host {sid} initiating sync at time={host_time}, state={host_state}")

    socketio.emit('force_sync', {
        'currentTime': host_time,
        'playerState': host_state,
    }, skip_sid=sid)

    socketio.emit('force_sync_ack', {
        'currentTime': host_time,
    }, to=sid)


def _broadcast_clients():
    """Send updated client list to all connected clients."""
    clients_list = []
    for sid, info in connected_clients.items():
        clients_list.append({
            'sid': sid,
            'hostname': info['hostname'],
            'ip': info['ip'],
        })
    socketio.emit('clients_update', {
        'count': len(clients_list),
        'clients': clients_list,
    })


# --- Main ---
if __name__ == '__main__':
    local_ip = get_local_ip()
    port = 5000

    # Check if yt-dlp is installed
    try:
        subprocess.run(['yt-dlp', '--version'], capture_output=True, timeout=5)
        ytdlp_ok = True
    except:
        ytdlp_ok = False

    print("=" * 60)
    print("  LAN URL CONTROLLER")
    print("=" * 60)
    print()
    print(f"  Server running at:")
    print(f"    Local:    http://127.0.0.1:{port}")
    print(f"    Network:  http://{local_ip}:{port}")
    print()
    print("  Open the Network URL on any device on the same LAN")
    print("  How to use:")
    print("    1. Any client clicks 'Become Host'")
    print("    2. Host pastes a YouTube URL")
    print("    3. Host can Play, Pause, Seek (forward/back) the video")
    print("    4. All connected clients auto-sync playback position!")
    print("    5. Press 'Force Sync All Clients' for adaptive RTT-based sync")
    print()
    if ytdlp_ok:
        print("  ✅ yt-dlp detected — audio streaming fallback is ACTIVE")
        print("     Embed-restricted videos will auto-switch to audio streaming")
        print("     Stream URLs extracted WITHOUT writing files to disk")
    else:
        print("  ⚠️  yt-dlp NOT installed — audio streaming fallback DISABLED")
        print("     Install: pip install yt-dlp")
    print()
    print("  Press Ctrl+C to stop the server")
    print("=" * 60)

    socketio.run(app, host='0.0.0.0', port=port, debug=False, allow_unsafe_werkzeug=True)