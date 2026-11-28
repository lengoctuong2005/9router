import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

home = Path.home()
node = home / '.nvm/versions/node/v24.19.0/bin/node'
source = home / '.local/share/router-companions/mcp-stdio-bridge/bridge.mjs'
token = secrets.token_hex(32)

with tempfile.TemporaryDirectory(prefix='mcp-reap-smoke-') as folder:
    temp = Path(folder)
    shutil.copyfile(source, temp / 'bridge.mjs')
    (temp / 'fixture.cjs').write_text('''
const readline = require('node:readline');
readline.createInterface({input: process.stdin}).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const respond = () => console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
  if (method === 'tools/call') setTimeout(respond, 1500);
  else respond();
});
''')
    fixture = {'command': str(node), 'args': [str(temp / 'fixture.cjs')]}
    (temp / 'registry.json').write_text(json.dumps({'servers': {'idle': fixture, 'busy': fixture}}))
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    env = dict(os.environ, HOME=folder, MCP_BRIDGE_PORT=str(port), MCP_BRIDGE_TOKEN=token,
               MCP_SERVERS_FILE=str(temp / 'registry.json'))

    def request(path, method='GET', payload=None, authenticated=True):
        headers = {'Authorization': f'Bearer {token}'} if authenticated else {}
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
        try:
            conn.request(method, path, json.dumps(payload) if payload else None, headers=headers)
            res = conn.getresponse()
            return res.status, json.load(res)
        finally:
            conn.close()

    def rpc(name, method):
        code, body = request(f'/mcp/{name}', 'POST', {'jsonrpc': '2.0', 'id': 1, 'method': method})
        assert code == 200 and 'result' in body, body

    def wait_for(check):
        deadline = time.monotonic() + 1.2
        while time.monotonic() < deadline:
            try:
                if check():
                    return
            except ConnectionRefusedError:
                pass
            time.sleep(0.02)
        raise AssertionError('Fixture did not reach the expected state')

    with subprocess.Popen([node, temp / 'bridge.mjs'], cwd=temp, env=env) as bridge:
        try:
            wait_for(lambda: request('/health')[0] == 200)
            assert request('/reap', 'POST', authenticated=False)[0] == 401
            rpc('idle', 'initialize')
            rpc('busy', 'initialize')
            code, before = request('/health')
            assert code == 200 and before['activeCount'] == 2 and before['totalChildRssMb'] > 0
            idle = next(child for child in before['activeChildren'] if child['name'] == 'idle')
            with ThreadPoolExecutor(max_workers=1) as pool:
                call = pool.submit(rpc, 'busy', 'tools/call')
                wait_for(lambda: any(child['name'] == 'busy' and child['inFlight'] == 1
                                     for child in request('/health')[1]['activeChildren']))
                code, reaped = request('/reap', 'POST')
                assert code == 200 and reaped['ok'] and reaped['reapedServers'] == ['idle'], reaped
                assert [child['name'] for child in reaped['activeChildren']] == ['busy'], reaped
                assert not Path(f'/proc/{idle["pid"]}').exists(), idle
                call.result(timeout=5)
            rpc('idle', 'initialize')
            assert request('/health')[1]['activeCount'] == 2
            print('MCP_REAP_SMOKE_PASS: auth required, idle process exited, busy request completed, restart on demand')
        finally:
            if bridge.poll() is None:
                bridge.terminate()
                bridge.wait(timeout=5)
