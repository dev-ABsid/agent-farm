# File bridge to the Muse VM (paths relative to its home, /home/hatch). Run with muse-cli's Python.
#   upload <local> <remote> · download <remote> <local> · stat <remote> · delete <remote>
# Prints one JSON line: {"ok": true, ...} or {"ok": false, "error": "..."}.
import base64, json, os, subprocess, sys, time

CHUNK = 40 * 1024          # request frames are capped at 64 KB after base64 + JSON
READ_CHUNK = 256 * 1024


def gateway():
    from muse_cli.cli import connect, load_config
    try:
        return connect(load_config())
    except Exception as err:
        if '502' not in str(err) and 'upgrade' not in str(err).lower():
            raise
        # The VM sleeps when idle; wake it and try once more.
        subprocess.run([os.path.expanduser('~/.local/bin/muse-cli'), 'wake'], capture_output=True, timeout=120)
        time.sleep(5)
        return connect(load_config())


def call(gw, method, body):
    res = gw.call_json(method, body=body, timeout=120)
    if isinstance(res, dict) and res.get('ok') is False:
        raise RuntimeError(json.dumps(res.get('error'))[:300])
    return res.get('result', res) if isinstance(res, dict) else res


def upload(gw, local, remote):
    size = os.path.getsize(local)
    with open(local, 'rb') as fh:
        first, sent = True, 0
        while True:
            chunk = fh.read(CHUNK)
            if not chunk and not first:
                break
            call(gw, 'fs.write', {'path': remote, 'overwrite': first, 'append': not first, 'create_parent': True,
                                  'data_base64': base64.b64encode(chunk).decode()})
            sent += len(chunk)
            first = False
            if not chunk:
                break
    got = call(gw, 'fs.stat', {'path': remote}).get('size')
    if got != size:
        raise RuntimeError(f'upload size mismatch: local {size}, remote {got}')
    return {'bytes': size}


def download(gw, remote, local):
    out, offset = bytearray(), 0
    while True:
        r = call(gw, 'fs.read', {'path': remote, 'offset': offset, 'len': READ_CHUNK})
        data = base64.b64decode(r.get('data_base64') or '')
        out += data
        offset += len(data)
        if r.get('eof') or not data:
            break
    os.makedirs(os.path.dirname(os.path.abspath(local)), exist_ok=True)
    with open(local, 'wb') as fh:
        fh.write(out)
    return {'bytes': len(out)}


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    gw = gateway()
    try:
        if cmd == 'upload':
            return upload(gw, *args)
        if cmd == 'download':
            return download(gw, *args)
        if cmd == 'stat':
            try:
                return call(gw, 'fs.stat', {'path': args[0]})
            except RuntimeError as err:
                if 'not_found' in str(err) or 'not found' in str(err):
                    return {'missing': True}
                raise
        if cmd == 'delete':
            return call(gw, 'fs.delete', {'path': args[0], 'recursive': True})
        raise RuntimeError(f'unknown command {cmd}')
    finally:
        gw.close()


if __name__ == '__main__':
    try:
        print(json.dumps({'ok': True, **(main() or {})}))
    except Exception as e:
        print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {str(e)[:300]}'}))
