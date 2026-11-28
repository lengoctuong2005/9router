import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

base = 'http://127.0.0.1:20199'
client = urllib.request.build_opener(urllib.request.ProxyHandler({}),
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def request(path, body=None, origin=None):
    headers = {'Accept': 'application/json'}
    if origin:
        headers['Origin'] = origin
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(f'{base}{path}', data=data, headers=headers)
    try:
        with client.open(req, timeout=4) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as exc:
        return exc.code, None


root = Path(__file__).resolve().parents[1]
node = Path.home() / '.nvm/versions/node/v24.19.0/bin/node'
app = root / 'cli/.maintenance-stage/app'
with tempfile.TemporaryDirectory(prefix='9router-smoke-') as scratch:
    env = {key: os.environ[key] for key in ('PATH', 'LANG') if key in os.environ}
    env.update(
        HOME=scratch, DATA_DIR=f'{scratch}/data', NODE_ENV='production',
        HOSTNAME='127.0.0.1', PORT='20199', JWT_SECRET=secrets.token_hex(32),
        INITIAL_PASSWORD=secrets.token_urlsafe(32), NATIVE_PERMISSIONS_HOME=scratch,
        NATIVE_CONTROL_HOME=scratch, NATIVE_CONTROL_SKIP_PROBES='1',
        NATIVE_HOOKS_HOME=scratch, NATIVE_ACTIVITY_PATH=f'{scratch}/activity.jsonl',
        MCP_PRESETS_PATH=f'{scratch}/presets.json', NATIVE_PERMISSIONS_SKIP_PROBES='1',
    )
    (Path(scratch) / '.claude' / 'rules').mkdir(parents=True, exist_ok=True)
    (Path(scratch) / '.claude' / 'rules' / 'ponytail.md').write_text('# Ponytail\n', encoding='utf-8')
    (Path(scratch) / '.claude' / 'rules' / 'intent-lock.md').write_text('# Intent\n', encoding='utf-8')
    (Path(scratch) / '.claude' / 'rules' / 'user-favorites.md').write_text('# Favs\n', encoding='utf-8')
    with subprocess.Popen([node, app / 'custom-server.js'], cwd=app, env=env) as process:
        def stop(signum, frame):
            if process.poll() is None:
                process.terminate()

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        try:
            deadline = time.monotonic() + 15
            while True:
                if process.poll() is not None:
                    raise RuntimeError(f'Staging process exited: {process.returncode}')
                try:
                    if request('/api/health') == (200, {'ok': True}):
                        break
                except urllib.error.URLError:
                    pass
                if time.monotonic() >= deadline:
                    raise RuntimeError('Staging health did not become ready')
                time.sleep(0.2)

            path = '/api/native-permissions'
            action = {'action': 'ops.reapMcpChildren'}
            ctrl = '/api/native-control'
            eco = {'action': 'mode.apply', 'modeId': 'eco', 'reapIdle': True}
            assert request(path)[0] == 401, 'GET without session'
            assert request(path, action, base)[0] == 401, 'POST without session'
            assert request(ctrl)[0] == 401, 'GET control without session'
            assert request(ctrl, eco, base)[0] == 401, 'POST control without session'
            assert request('/api/native-topology')[0] == 401, 'GET topology without session'
            assert request('/api/auth/login', {'password': env['INITIAL_PASSWORD']}, base)[0] == 200, 'login'
            status, state = request(path)
            assert status == 200 and state['stackHealth']['bridge']['status'] == 'skipped', 'authenticated health'
            assert request(path, action)[0] == 403, 'POST without write origin'
            assert request(path, {**action, 'force': True}, base)[0] == 400, 'POST with extra field'
            assert request(path, action, base)[0] == 200, 'authenticated action'
            c_status, c_state = request(ctrl)
            assert c_status == 200 and len(c_state['modes']) == 6, 'authenticated control GET'
            assert request(ctrl, eco)[0] == 403, 'POST control without write origin'
            assert request(ctrl, {'action': 'rule.toggle', 'harness': 'claude', 'name': '../x.md', 'enabled': False}, base)[0] == 400, 'traversal rejected'
            assert request(ctrl, {'action': 'rule.toggle', 'harness': 'claude', 'name': 'user-favorites.md', 'enabled': False}, base)[0] == 400, 'protected rule rejected'
            m_status, m_state = request(ctrl, eco, base)
            assert m_status == 200 and m_state['activeMode'] == 'eco', 'mode eco applied'
            assert (Path(scratch) / '.claude' / 'rules' / 'intent-lock.md').exists(), 'intent-lock preserved on disk for prefix cache'
            assert (Path(scratch) / '.claude' / 'rules' / 'ponytail.md').exists(), 'ponytail kept'
            cs_data = json.loads((Path(scratch) / '.9router' / 'control-state.json').read_text(encoding='utf-8'))
            assert isinstance(cs_data.get('effectiveRuleMap'), dict), 'effectiveRuleMap recorded in control-state'
            assert (Path(scratch) / '.9router' / 'control-state.json').stat().st_mode & 0o777 == 0o600, 'control-state 0600'
            d_status, d_state = request(ctrl, {'action': 'auto.detect', 'cwd': scratch, 'prompt': 've mach PCB KiCad STM32', 'trigger': 'prompt', 'apply': False}, base)
            assert d_status == 200 and d_state['actionResult']['detection']['recommendedMode'] == 'hardware', 'auto detect hardware preview'
            l_status, l_state = request(ctrl, {'action': 'auto.setConfig', 'autoSwitchEnabled': True, 'modeLocked': True, 'autoReapOnSwitch': True}, base)
            assert l_status == 200 and l_state['auto']['modeLocked'] is True, 'auto lock set'
            ld_status, ld_state = request(ctrl, {'action': 'auto.detect', 'cwd': scratch, 'prompt': 've mach PCB KiCad STM32', 'trigger': 'prompt', 'apply': True}, base)
            assert ld_status == 200 and ld_state['actionResult']['applied'] is False and ld_state['actionResult']['skippedReason'] == 'mode_locked', 'locked auto detect skipped'
            with client.open(f'{base}/dashboard/native-control', timeout=4) as page_res:
                assert page_res.status == 200, 'dashboard native-control page 200'
            t_status, t_state = request('/api/native-topology')
            assert t_status == 200 and isinstance(t_state.get('nodes'), list) and isinstance(t_state.get('edges'), list), 'authenticated topology GET'
            k_status, k_state = request('/api/native-knowledge?tab=overview')
            assert k_status == 200 and 'skills' in k_state, 'authenticated knowledge overview GET'
            h_status, h_state = request('/api/native-hygiene')
            assert h_status == 200 and 'buckets' in h_state, 'authenticated hygiene GET'
            g_status, g_state = request('/api/native-guide', {'action': 'route', 'prompt': 'hello', 'cwd': scratch}, base)
            assert g_status == 200 and g_state.get('skipped') is True and g_state.get('tokens') == 0, 'native-guide trivial route'
            btw_status, btw_state = request('/api/native-guide', {'action': 'btw', 'prompt': 'hello', 'cwd': scratch}, base)
            assert btw_status == 200 and btw_state.get('ephemeral') is True, 'native-guide btw ephemeral'
            ho_status, ho_state = request('/api/native-guide', {'action': 'handoff.build', 'sessionKey': 'smoke-s1', 'goal': 'finish smoke test', 'cwd': scratch}, base)
            assert ho_status == 200 and 'draftPrompt' in ho_state, 'native-guide handoff.build'
            for tab in ('graph', 'db-health', 'sessions', 'curator'):
                kt_status, kt_state = request(f'/api/native-knowledge?tab={tab}')
                assert kt_status == 200 and isinstance(kt_state, dict), f'native-knowledge tab={tab}'
            mcp_status, mcp_state = request('/api/native-mcp')
            assert mcp_status in (200, 502, 503), f'native-mcp expected 200 or 502/503 without upstream token, got {mcp_status}'
            if mcp_status == 200:
                assert 'localRegistry' in mcp_state, 'native-mcp localRegistry'
            meas_status, meas_state = request('/api/native-activity/measurements')
            assert meas_status == 200 and isinstance(meas_state, dict), 'native-activity measurements'
            ab_get_s, ab_get = request('/api/native-agents')
            assert ab_get_s == 200 and 'agents' in ab_get and 'rooms' in ab_get, 'native-agents GET'
            work_file = str(Path(scratch) / 'demo.js')
            Path(work_file).write_text('export const x = 1;\n', encoding='utf-8')
            r1_s, _ = request('/api/native-agents', {'action': 'agent.register', 'sessionId': 'smoke-a', 'harness': 'claude', 'cwd': scratch, 'task': 'edit demo', 'pid': os.getpid()}, base)
            assert r1_s == 200, 'agent A register'
            r2_s, _ = request('/api/native-agents', {'action': 'agent.register', 'sessionId': 'smoke-b', 'harness': 'gemini', 'cwd': scratch, 'task': 'delete demo', 'pid': os.getpid()}, base)
            assert r2_s == 200, 'agent B register'
            cl_s, _ = request('/api/native-agents', {'action': 'claim.add', 'sessionId': 'smoke-a', 'paths': [work_file], 'kind': 'editing', 'mode': 'exclusive', 'intent': 'refactor x'}, base)
            assert cl_s == 200, 'agent A claim'
            cf_s, cf = request('/api/native-agents', {'action': 'conflict.check', 'sessionId': 'smoke-b', 'paths': [work_file], 'op': 'delete', 'command': f'rm -f {work_file}', 'cwd': scratch}, base)
            cf_list = cf if isinstance(cf, list) else (cf or {}).get('conflicts', [])
            assert cf_s == 200 and len(cf_list) >= 1, f'conflict detected: {cf}'
            rm_s, rm = request('/api/native-agents', {'action': 'room.create', 'topic': 'Smoke decision', 'projectRoot': scratch, 'mode': 'decision', 'createdBy': 'smoke-a', 'members': ['smoke-a', 'smoke-b']}, base)
            room_id = (rm or {}).get('id') or (rm or {}).get('room', {}).get('id')
            assert rm_s == 200 and room_id, f'room create: {rm}'
            pm_s, _ = request('/api/native-agents', {'action': 'room.post', 'roomId': room_id, 'from': 'smoke-a', 'kind': 'proposal', 'body': 'Keep demo.js'}, base)
            assert pm_s == 200, 'room post'
            rd_s, rd = request('/api/native-agents', {'action': 'room.read', 'roomId': room_id, 'sessionId': 'smoke-b'}, base)
            assert rd_s == 200 and 'untrusted_content' in str(rd), f'room read envelope: {rd}'
            sb_s, sb = request('/api/native-agents', {'action': 'shadow.backup', 'paths': [work_file], 'cwd': scratch}, base)
            assert sb_s == 200, f'shadow backup: {sb}'
            hook_env = {**env, 'NINEROUTER_PORT': '20199'}
            hook_proc = subprocess.run(
                ['python3', '-I', str(root / 'scripts/agent-board-hook.py'), 'pre_tool', '--harness', 'claude'],
                input=json.dumps({'session_id': 'smoke-b', 'cwd': scratch, 'tool_name': 'Bash', 'tool_input': {'command': f'rm -f {work_file}'}}),
                text=True, capture_output=True, timeout=5, env=hook_env
            )
            assert hook_proc.returncode == 0, f'hook pre_tool rc={hook_proc.returncode} err={hook_proc.stderr}'
            for dash_path in ('/dashboard', '/dashboard/skills', '/dashboard/agents', '/dashboard/native-control', '/dashboard/native-hooks', '/dashboard/native-activity'):
                with client.open(f'{base}{dash_path}', timeout=4) as dash_res:
                    assert dash_res.status == 200, f'{dash_path} page 200'
            print('STAGING_SMOKE_PASS: health, login, origin, reap, 6-mode control, auto-detect, native knowledge/topology, hub APIs, and Agent Board/Meeting Room verified', flush=True)
        finally:
            stop(None, None)
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
