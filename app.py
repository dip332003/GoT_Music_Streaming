#!/usr/bin/env python3
"""
LAN URL Controller
- Hosts a web page accessible to all devices on the local network
- Any client can click "Become Host" to become the URL broadcaster
- The host sends URLs (YouTube, any website) that auto-update on all connected clients
- Host can play, pause, seek YouTube videos remotely on all clients
- Clients auto-sync playback time every 3 seconds to stay in perfect sync
- Adaptive force sync uses RTT measurement + client ACKs for low-latency sync
- URLs render inside an iframe on every client's browser in real-time

Dependencies: pip install flask flask-socketio
"""

import socket
from flask import Flask, render_template, request
from flask_socketio import SocketIO, emit

app = Flask(__name__)
app.config['SECRET_KEY'] = 'lan-url-controller-secret-key'
socketio = SocketIO(app, cors_allowed_origins="*")

# --- State ---
current_host = None       # sid of the current host
current_url = ""          # the current URL being broadcast
connected_clients = {}    # sid -> {"hostname": str, "ip": str}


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


# ============================================================
# ADAPTIVE RTT-BASED FORCE SYNC EVENTS
# ============================================================

@socketio.on('ping_test')
def handle_ping_test(data):
    """
    Host pings all clients to measure round-trip time.
    Client immediately echoes back with their sid.
    """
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
    """
    Step 1 of adaptive force sync:
    Host tells all viewers to pause and seek to a specific position.
    Clients will ACK once their seek completes.
    """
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
    """
    Step 2 of adaptive force sync:
    Host broadcasts a future timestamp for all viewers to play at.
    All viewers play at the exact same moment using setTimeout.
    """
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
    """
    Client confirms it has finished seeking to the target position.
    Relay back to the host so it knows how many clients are ready.
    """
    sid = request.sid
    global current_host

    if current_host:
        socketio.emit('sync_ready_ack', {
            'sid': sid
        }, to=current_host)


# ============================================================
# LEGACY FORCE SYNC (Keep for backward compatibility)
# ============================================================

@socketio.on('force_sync')
def handle_force_sync(data):
    """
    Legacy Force Sync: Host requests all clients to pause, seek to host's position,
    then play simultaneously (older approach without timestamp scheduling).
    """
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

    print("=" * 60)
    print("  LAN URL CONTROLLER")
    print("=" * 60)
    print()
    print(f"  Server running at:")
    print(f"    Local:    http://127.0.0.1:{port}")
    print(f"    Network:  http://{local_ip}:{port}")
    print()
    print("  Open the Network URL on any device on the same LAN")
    print("  (phone, laptop, tablet, another PC)")
    print()
    print("  How to use:")
    print("    1. Any client clicks 'Become Host'")
    print("    2. Host pastes a YouTube URL")
    print("    3. Host can Play, Pause, Seek (forward/back) the video")
    print("    4. All connected clients auto-sync playback position!")
    print("    5. Press 'Force Sync All Clients' for adaptive RTT-based sync")
    print()
    print("  Press Ctrl+C to stop the server")
    print("=" * 60)

    socketio.run(app, host='0.0.0.0', port=port, debug=False, allow_unsafe_werkzeug=True)