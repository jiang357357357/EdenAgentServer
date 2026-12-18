// These are text resources in the skill snapshot. Reading a resource never launches it.
const windows = `$extensions = $env:PATHEXT -split ';'
"exeEnabled=$($extensions -contains '.EXE') cmdEnabled=$($extensions -contains '.CMD')"
"interpreterPresent=$([bool]($env:ComSpec -and (Test-Path -LiteralPath $env:ComSpec -PathType Leaf)))"
"proxyEnv=$([bool]($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:ALL_PROXY))"
"cwdExists=$(Test-Path -LiteralPath (Get-Location).Path -PathType Container)"
foreach ($name in 'node.exe','npm.cmd','py.exe','python.exe','git.exe','wsl.exe','chrome.exe','msedge.exe') {
  $app = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $state = if (!$app) { 'not-on-path' } elseif ($app.Source -like '*WindowsApps*') { 'alias-check-required' } else { 'on-path' }
  "$name=$state"
}
if ($extensions -contains '.EXE') {
  $LASTEXITCODE = $null
  & "$env:SystemRoot\\System32\\cmd.exe" /d /c 'exit 37'
  "nativeExitProbe=$LASTEXITCODE"
  if ($LASTEXITCODE -ne 37) { exit 1 }
} else { exit 1 }`

const linux = `case "$-" in *i*) echo shell=interactive ;; *) echo shell=noninteractive ;; esac
if [ -n "$BASH_VERSION" ]; then echo shellFamily=bash; else echo shellFamily=other; fi
if [ -n "$VIRTUAL_ENV$CONDA_PREFIX" ]; then echo pythonEnv=set; else echo pythonEnv=unset; fi
if [ -n "$HTTP_PROXY$HTTPS_PROXY$ALL_PROXY$http_proxy$https_proxy$all_proxy" ]; then echo proxyEnv=set; else echo proxyEnv=unset; fi
if [ -w . ]; then echo cwdWritable=yes; else echo cwdWritable=no; fi
if [ -n "$TMPDIR" ] && [ -w "$TMPDIR" ]; then echo tmpdir=writable; else echo tmpdir=unset-or-unwritable; fi
for tool in git node npm pnpm python3 python pip3 uv chromium google-chrome getent curl; do
  if command -v "$tool" >/dev/null 2>&1; then echo "$tool=found"; else echo "$tool=missing"; fi
done`

const wsl = `if [ -z "$WSL_DISTRO_NAME" ] && ! grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null; then
  echo wsl=unconfirmed
  exit 2
fi
if command -v wslinfo >/dev/null 2>&1; then wslinfo --networking-mode || echo mode=unknown; fi
if [ -n "$HTTP_PROXY$HTTPS_PROXY$ALL_PROXY$http_proxy$https_proxy$all_proxy" ]; then echo proxyEnv=set; else echo proxyEnv=unset; fi
if [ -L /etc/resolv.conf ]; then
  if [ ! -e /etc/resolv.conf ]; then echo resolv=broken-or-inaccessible-link; exit 1; fi
  echo resolv=symlink
fi
if [ ! -f /etc/resolv.conf ] || [ ! -r /etc/resolv.conf ]; then echo resolv=missing-or-unreadable; exit 1; fi
while read -r key value rest; do
  if [ "$key" = nameserver ] && [ -n "$value" ]; then echo nameserver=declared; exit 0; fi
done < /etc/resolv.conf
echo nameserver=not-declared
exit 1`

const dependencies = `import importlib.util
import os
import sys

print("python", sys.version.split()[0], "venv", sys.prefix != sys.base_prefix)
print("prefix_matches_VIRTUAL_ENV", os.path.normcase(os.path.abspath(os.environ["VIRTUAL_ENV"])) == os.path.normcase(sys.prefix) if os.getenv("VIRTUAL_ENV") else "unset")
for name in ("pip", "venv", "playwright"):
    try:
        spec = importlib.util.find_spec(name)
        print(name, "discoverable" if spec else "not-found")
    except (ImportError, ValueError, OSError) as exc:
        print(name, type(exc).__name__)`

// One fixed public target. Never print response bodies, redirects, proxy addresses or exception messages.
const network = `import socket
import urllib.error
import urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

host = "registry.npmjs.org"
dns_ok = False
try:
    dns_ok = bool(socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM))
    print("dns", dns_ok)
except OSError as exc:
    print("dns", type(exc).__name__, exc.errno)
http_ok = False
try:
    with urllib.request.build_opener(NoRedirect).open("https://" + host + "/-/ping", timeout=5) as response:
        print("https", response.status)
        http_ok = response.status == 200
except urllib.error.HTTPError as exc:
    print("https", exc.code)
except (OSError, ValueError) as exc:
    print("https", type(getattr(exc, "reason", exc)).__name__)
raise SystemExit(0 if dns_ok and http_ok else 1)`

export const diagnosticScripts = {
  'scripts/inspect-windows.ps1': windows,
  'scripts/inspect-linux.sh': linux,
  'scripts/inspect-wsl.sh': wsl,
  'scripts/check-dependencies.py': dependencies,
  'scripts/check-network.py': network,
} as const
