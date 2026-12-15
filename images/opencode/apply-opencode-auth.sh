#!/bin/sh
# Reconcile the complete managed set. Credentials travel only on stdin.
set -eu
umask 077
exec python3 -I - 3<&0 <<'PY'
import fcntl, hashlib, json, os, tempfile
from pathlib import Path

root = Path.home() / '.local/share/opencode'
root.mkdir(parents=True, exist_ok=True)
auth = root / 'auth.json'
state = root / '.team-auth.json'

def read(path):
    value = json.loads(path.read_bytes()) if path.exists() else {}
    if not isinstance(value, dict):
        raise SystemExit('invalid auth file')
    return value

def save(path, value):
    tmp = tempfile.NamedTemporaryFile(dir=root, delete=False)
    try:
        with tmp:
            tmp.write(json.dumps(value, allow_nan=False).encode())
            tmp.flush()
            os.fsync(tmp.fileno())
        if path == auth and read(auth) != before:
            raise SystemExit('auth changed during apply')
        os.replace(tmp.name, path)
        fd = os.open(root, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        Path(tmp.name).unlink(missing_ok=True)

def digest(entry):
    return hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest()

payload = json.load(os.fdopen(3))
entries = payload.get('entries')
if not isinstance(entries, dict):
    raise SystemExit('invalid auth payload')
lock = (root / '.team-auth.lock').open('a')
fcntl.flock(lock, fcntl.LOCK_EX)
before = read(auth)
if 'brokerEdit' in payload:
    edit = payload['brokerEdit']
    if before != edit['expected']:
        raise SystemExit('broker auth changed')
    save(auth, edit['next'])
    if read(auth) != edit['next']:
        raise SystemExit('broker verification failed')
    print('{"brokerVerified":true}')
    raise SystemExit(0)
after = before.copy()
owned = read(state)
desired = {p: e for p, e in entries.items() if isinstance(e, dict) and e.get('type') == 'api'}
blocked = 0
openai_blocked = False
if payload.get('verify') and len(desired) != len(entries):
    raise SystemExit('invalid managed set')
legacy = set(payload.get('legacy', []))
def legacy_match(provider, entry):
    if not isinstance(entry, dict) or entry.get('type') != 'api':
        return False
    key = entry.get('key')
    return isinstance(key, str) and hashlib.sha256((provider + '\0' + key).encode()).hexdigest() in legacy

# Adopt only evidenced copies. An unchanged copy still needs a journal for
# later removal. Never restore a legacy copy stashed by an earlier rotation.
for p, entry in before.items():
    if legacy_match(p, entry) and p not in owned:
        owned[p] = {'hashes': [digest(entry)]}
for p, record in list(owned.items()):
    if legacy_match(p, record.get('previous')):
        del record['previous']
    hashes = record.get('hashes')
    if not isinstance(hashes, list) or not hashes or not all(isinstance(h, str) and len(h) == 64 for h in hashes):
        raise SystemExit('invalid auth journal')
    if digest(before.get(p)) not in hashes:
        del owned[p]  # changed independently
    elif p not in desired:
        if 'previous' in record:
            after[p] = record['previous']
        else:
            after.pop(p, None)

for p, entry in desired.items():
    if not isinstance(entry.get('key'), str) or not entry['key']:
        raise SystemExit('invalid API entry')
    current = before.get(p)
    if current == entry:
        continue  # never claim an identical personal key
    oauth = isinstance(current, dict) and current.get('type') == 'oauth'
    admin_grant = (oauth and p == 'openai' and isinstance(current.get('refresh'), str)
                   and hashlib.sha256(current['refresh'].encode()).hexdigest() == payload.get('adminGrant'))
    if p in before and not admin_grant and (not isinstance(current, dict) or current.get('type') != 'api'):
        blocked += 1
        openai_blocked |= p == 'openai'
        continue
    if p not in owned:
        owned[p] = {'hashes': []}
        if current is not None and not admin_grant:
            owned[p]['previous'] = current
    owned[p]['hashes'] = ([digest(current)] if owned[p]['hashes'] else []) + [digest(entry)]
    after[p] = entry

# Journal both fingerprints before replacement so interruption during rotation
# cannot lose the prior personal value or orphan a managed entry.
changed = sorted(p for p in before.keys() | after.keys() if before.get(p) != after.get(p))
if changed:
    save(state, owned)
    if read(auth) != before:
        raise SystemExit('auth changed during apply')
    save(auth, after)
if read(auth) != after:
    raise SystemExit('auth verification failed')
for p in list(owned):
    if p not in desired:
        del owned[p]
    else:
        owned[p]['hashes'] = [digest(after[p])]
if read(state) != owned:
    save(state, owned)
if read(state) != owned or read(auth) != after:
    raise SystemExit('auth verification failed')
receipt = {'changed': changed}
if payload.get('verify'):
    receipt.update(verified=True, blocked=blocked)
    if 'legacy' in payload:
        receipt.update(legacyChecked=True, openaiBlocked=openai_blocked)
print(json.dumps(receipt))
PY
