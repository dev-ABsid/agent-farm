# Muse (muse.ai) plan usage via the web app's settings server action. Run with muse-cli's Python (it has curl_cffi,
# which muse.ai's bot protection requires). Prints one JSON line. Never prints cookies.
import json, os, sys

def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ''
    if not action:
        return {'ok': False, 'error': 'no usage action id configured'}
    try:
        from curl_cffi import requests
    except ImportError:
        return {'ok': False, 'error': 'curl_cffi missing (install muse-cli with uv)'}
    path = os.path.expanduser('~/.config/muse-cli/cookies.txt')
    try:
        cookies = open(path).read().strip()
    except OSError:
        return {'ok': False, 'error': 'no muse login (cookies.txt missing)'}
    r = requests.post('https://muse.ai/settings', data='[{"includeAgreement":false}]', impersonate='firefox', timeout=30, headers={
        'Cookie': cookies, 'Accept': 'text/x-component', 'Content-Type': 'text/plain;charset=UTF-8',
        'next-action': action, 'Origin': 'https://muse.ai', 'Referer': 'https://muse.ai/settings'})
    if r.status_code in (401, 403):
        return {'ok': False, 'error': f'muse login expired (HTTP {r.status_code})'}
    for line in r.text.splitlines():
        _, _, value = line.partition(':')
        try:
            data = json.loads(value)
        except ValueError:
            continue
        sub = data.get('subscription') if isinstance(data, dict) else None
        if isinstance(sub, dict):
            usage = sub.get('usage') or {}
            return {'ok': True, 'tier': (sub.get('tier') or {}).get('name'), 'percentUsed': usage.get('percentUsed'),
                    'resetsAt': usage.get('resetsAt'), 'quotaStatus': usage.get('quotaStatus'),
                    'topupBalance': sub.get('topupBalance'), 'topupTotal': sub.get('topupTotal'),
                    'topupLabel': sub.get('topupRowValueLabel')}
    return {'ok': False, 'error': f'usage action changed (HTTP {r.status_code}): muse.ai changed the id; see Muse usage in the agent-farm skill'}

if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except Exception as e:  # network errors etc.
        print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {str(e)[:160]}'}))
