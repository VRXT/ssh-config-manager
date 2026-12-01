// Plain-node tests for the system lookup: the server's answers are recorded texts, and on Unix
// the command is also really run by each shell that is installed here.  npm test
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const p = require('../out/osProbe');

let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log('  ok  ' + name);
};

// What the command printed on 26 kinds of servers, and how each must be read. N stands for the
// random word of the run. The os-release texts are cut down to the lines that matter plus a
// little realistic clutter. `os` is the value that is stored for the host.
const SAMPLES = [
{ name: '01 ubuntu 24.04, cloud user, MOTD noise from .bashrc', out: `Welcome to my server!
Last backup: ok
N_NIX
k=Linux
r=6.8.0-45-generic
m=x86_64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
VERSION="24.04.1 LTS (Noble Numbat)"
VERSION_CODENAME=noble
ID=ubuntu
ID_LIKE=debian
HOME_URL="https://www.ubuntu.com/"
UBUNTU_CODENAME=noble

N_EOF
c=apt-get
c=sudo
c=curl
c=wget
c=systemctl
a=sudo
N_END
`, expect: { ok: true, family: 'linux', distro: 'ubuntu', version: '24.04', pretty: 'Ubuntu 24.04.1 LTS', arch: 'x64', pm: 'apt', pmSupported: true, init: 'systemd', priv: 'sudo-nopasswd', shell: 'bash' }, os: 'ubuntu:24.04:apt:x64:systemd:bash' },

{ name: '02 proxmox VE 8 (debian 12), root', out: `N_NIX
k=Linux
r=6.8.12-4-pve
m=x86_64
u=0
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
VERSION_ID="12"
VERSION="12 (bookworm)"
VERSION_CODENAME=bookworm
ID=debian
HOME_URL="https://www.debian.org/"

N_EOF
f=/etc/pve
c=apt-get
c=curl
c=wget
c=systemctl
c=pveversion
N_END
`, expect: { family: 'linux', distro: 'debian', version: '12', arch: 'x64', pm: 'apt', pmSupported: true, init: 'systemd', priv: 'root', shell: 'bash', platform: 'proxmox' }, os: 'debian:12:apt:x64:systemd:bash:proxmox' },

{ name: '03 raspberry pi os 64-bit (ID=debian + /etc/rpi-issue), CRLF line ends', out: `N_NIX
k=Linux
r=6.6.51+rpt-rpi-v8
m=aarch64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
VERSION_ID="12"
VERSION_CODENAME=bookworm
ID=debian

N_EOF
f=/etc/rpi-issue
c=apt-get
c=sudo
c=curl
c=wget
c=systemctl
a=sudo
N_END
`.replace(/\n/g, '\r\n'), expect: { distro: 'debian', version: '12', arch: 'arm64', pm: 'apt', priv: 'sudo-nopasswd', platform: 'raspberrypi' }, os: 'debian:12:apt:arm64:systemd:bash:raspberrypi' },

{ name: '04 amazon linux 2 (yum only)', out: `N_NIX
k=Linux
r=5.10.226-214.880.amzn2.x86_64
m=x86_64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="Amazon Linux"
VERSION="2"
ID="amzn"
ID_LIKE="centos rhel fedora"
VERSION_ID="2"
PRETTY_NAME="Amazon Linux 2"
CPE_NAME="cpe:2.3:o:amazon:amazon_linux:2"

N_EOF
c=yum
c=sudo
c=curl
c=systemctl
a=sudo
N_END
`, expect: { distro: 'amzn', version: '2', idLike: ['centos', 'rhel', 'fedora'], pm: 'yum', pmSupported: true, priv: 'sudo-nopasswd' }, os: 'amzn:2:yum:x64:systemd:bash' },

{ name: '05 amazon linux 2023 on graviton (dnf)', out: `N_NIX
k=Linux
r=6.1.112-124.190.amzn2023.aarch64
m=aarch64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="Amazon Linux"
VERSION="2023"
ID="amzn"
ID_LIKE="fedora"
VERSION_ID="2023"
PLATFORM_ID="platform:al2023"
PRETTY_NAME="Amazon Linux 2023.6.20241121"

N_EOF
c=dnf
c=yum
c=sudo
c=curl
c=systemctl
a=sudo
N_END
`, expect: { distro: 'amzn', version: '2023', arch: 'arm64', pm: 'dnf', pmSupported: true }, os: 'amzn:2023:dnf:arm64:systemd:bash' },

{ name: '06 rocky 9, sudo asks for a password, zsh login shell', out: `N_NIX
k=Linux
r=5.14.0-427.13.1.el9_4.x86_64
m=x86_64
u=1001
s=/usr/bin/zsh
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="Rocky Linux"
VERSION="9.4 (Blue Onyx)"
ID="rocky"
ID_LIKE="rhel centos fedora"
VERSION_ID="9.4"
PLATFORM_ID="platform:el9"
PRETTY_NAME="Rocky Linux 9.4 (Blue Onyx)"

N_EOF
c=dnf
c=yum
c=sudo
c=curl
c=systemctl
N_END
`, expect: { distro: 'rocky', version: '9.4', pm: 'dnf', priv: 'sudo', shell: 'zsh' }, os: 'rocky:9.4:dnf:x64:systemd:zsh' },

{ name: '07 centos 7 (yum, no dnf)', out: `N_NIX
k=Linux
r=3.10.0-1160.119.1.el7.x86_64
m=x86_64
u=0
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="CentOS Linux"
VERSION="7 (Core)"
ID="centos"
ID_LIKE="rhel fedora"
VERSION_ID="7"
PRETTY_NAME="CentOS Linux 7 (Core)"

N_EOF
c=yum
c=sudo
c=curl
c=systemctl
N_END
`, expect: { distro: 'centos', version: '7', pm: 'yum', priv: 'root' }, os: 'centos:7:yum:x64:systemd:bash' },

{ name: '08 opensuse leap 15.6', out: `N_NIX
k=Linux
r=6.4.0-150600.23.25-default
m=x86_64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="openSUSE Leap"
VERSION="15.6"
ID="opensuse-leap"
ID_LIKE="suse opensuse"
VERSION_ID="15.6"
PRETTY_NAME="openSUSE Leap 15.6"

N_EOF
c=zypper
c=sudo
c=curl
c=systemctl
N_END
`, expect: { distro: 'opensuse-leap', version: '15.6', pm: 'zypper', pmSupported: true, priv: 'sudo' }, os: 'opensuse-leap:15.6:zypper:x64:systemd:bash' },

{ name: '09 arch linux (no VERSION_ID), fish login shell', out: `N_NIX
k=Linux
r=6.11.6-arch1-1
m=x86_64
u=1000
s=/usr/bin/fish
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="Arch Linux"
PRETTY_NAME="Arch Linux"
ID=arch
BUILD_ID=rolling
ANSI_COLOR="38;2;23;147;209"

N_EOF
c=pacman
c=sudo
c=curl
c=systemctl
N_END
`, expect: { distro: 'arch', version: 'rolling', pm: 'pacman', shell: 'fish', priv: 'sudo' }, os: 'arch:rolling:pacman:x64:systemd:fish' },

{ name: '10 alpine 3.20 (apk, openrc, doas, busybox ash)', out: `N_NIX
k=Linux
r=6.6.58-0-lts
m=x86_64
u=1000
s=/bin/ash
p=init
N_FILE /etc/os-release
NAME="Alpine Linux"
ID=alpine
VERSION_ID=3.20.3
PRETTY_NAME="Alpine Linux v3.20"
HOME_URL="https://alpinelinux.org/"

N_EOF
c=apk
c=doas
c=wget
c=rc-service
N_END
`, expect: { distro: 'alpine', version: '3.20.3', pm: 'apk', init: 'openrc', priv: 'doas', shell: 'ash', tools: ['wget'] }, os: 'alpine:3.20.3:apk:x64:openrc:ash' },

{ name: '11 openwrt 23.05 router (opkg, procd, root, mips)', out: `N_NIX
k=Linux
r=5.15.150
m=mips
u=0
s=/bin/ash
p=procd
N_FILE /etc/os-release
NAME="OpenWrt"
VERSION="23.05.3"
ID="openwrt"
ID_LIKE="lede openwrt"
PRETTY_NAME="OpenWrt 23.05.3"
VERSION_ID="23.05.3"
OPENWRT_ARCH="mipsel_24kc"

N_EOF
c=opkg
c=wget
N_END
`, expect: { distro: 'openwrt', version: '23.05.3', pm: 'opkg', init: 'procd', priv: 'root', arch: 'mips', shell: 'ash' }, os: 'openwrt:23.05.3:opkg:mips:procd:ash' },

{ name: '12 macos 15 on apple silicon (brew only at its fixed path)', out: `N_NIX
k=Darwin
r=24.1.0
m=arm64
u=501
s=/bin/zsh
v=15.1.1
c=sudo
c=curl
b=/opt/homebrew/bin/brew
N_END
`, expect: { family: 'macos', distro: 'macos', version: '15.1.1', pretty: 'macOS 15.1.1', arch: 'arm64', pm: 'brew', pmFound: true, init: 'launchd', priv: 'sudo', shell: 'zsh', brew: '/opt/homebrew/bin/brew' }, os: 'macos:15.1.1:brew:arm64:launchd:zsh' },

{ name: '13 freebsd 14.1, root with csh', out: `N_NIX
k=FreeBSD
r=14.1-RELEASE-p5
m=amd64
u=0
s=/bin/csh
N_FILE /etc/os-release
NAME=FreeBSD
VERSION="14.1-RELEASE-p5"
VERSION_ID="14.1"
ID=freebsd
PRETTY_NAME="FreeBSD 14.1-RELEASE-p5"

N_EOF
c=pkg
N_END
`, expect: { family: 'freebsd', distro: 'freebsd', version: '14.1', arch: 'x64', pm: 'pkg', pmSupported: true, init: 'rc', priv: 'root', shell: 'csh' }, os: 'freebsd:14.1:pkg:x64:rc:csh' },

{ name: '14 openbsd 7.6 (no os-release, doas, ksh)', out: `N_NIX
k=OpenBSD
r=7.6
m=amd64
u=1000
s=/bin/ksh
c=pkg_add
c=doas
N_END
`, expect: { family: 'openbsd', distro: 'openbsd', version: '7.6', pretty: 'OpenBSD 7.6', pm: 'pkg_add', init: 'rc', priv: 'doas', shell: 'ksh' }, os: 'openbsd:7.6:pkg_add:x64:rc:ksh' },

{ name: '15 windows 11, cmd.exe default shell, admin, winget', out: `N_WIN \r
\r
Microsoft Windows [Version 10.0.22631.4460]\r
PROCESSOR_ARCHITECTURE=AMD64\r
C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe\r
\r
GROUP INFORMATION\r
-----------------\r
\r
Group Name                             Type             SID          Attributes\r
====================================== ================ ============ ==================================================\r
Everyone                               Well-known group S-1-1-0      Mandatory group, Enabled by default, Enabled group\r
BUILTIN\\Administrators                 Alias            S-1-5-32-544 Mandatory group, Enabled by default, Enabled group, Group owner\r
NT AUTHORITY\\NETWORK                   Well-known group S-1-5-2      Mandatory group, Enabled by default, Enabled group\r
Mandatory Label\\High Mandatory Level   Label            S-1-16-12288\r
N_END\r
`, expect: { family: 'windows', distro: 'windows', version: '10.0.22631.4460', pretty: 'Windows 11 (10.0.22631.4460)', arch: 'x64', pm: 'winget', pmSupported: true, init: 'windows', priv: 'admin', shell: 'cmd' }, os: 'windows:10.0.22631:winget:x64:windows:cmd' },

{ name: '16 windows server 2022, powershell default shell, standard user, chocolatey, german ver text', out: `N_WIN\r
e=Desktop\r
\r
Microsoft Windows [Version 10.0.20348.2849]\r
PROCESSOR_ARCHITECTURE=AMD64\r
C:\\ProgramData\\chocolatey\\bin\\choco.exe\r
\r
GRUPPENINFORMATIONEN\r
--------------------\r
\r
Jeder                                  Bekannte Gruppe S-1-1-0      Verbindliche Gruppe\r
VORDEFINIERT\\Benutzer                  Alias           S-1-5-32-545 Verbindliche Gruppe\r
Verbindliche Beschriftung\\Mittlere Verbindlichkeitsstufe Bezeichnung S-1-16-8192\r
N_END\r
`, expect: { family: 'windows', version: '10.0.20348.2849', pretty: 'Windows Server 2022 (10.0.20348.2849)', pm: 'choco', priv: 'user', shell: 'powershell' }, os: 'windows:10.0.20348:choco:x64:windows:powershell' },

{ name: '17 nixos (found, but not usable for install recipes)', out: `N_NIX
k=Linux
r=6.6.60
m=x86_64
u=1000
s=/run/current-system/sw/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
ID=nixos
NAME=NixOS
VERSION="24.05 (Uakari)"
VERSION_ID="24.05"
PRETTY_NAME="NixOS 24.05 (Uakari)"

N_EOF
f=/etc/NIXOS
c=nix-env
c=sudo
c=curl
c=systemctl
N_END
`, expect: { distro: 'nixos', version: '24.05', pm: 'nix', pmFound: true, pmSupported: false, pmWhy: 'declarative' }, os: 'nixos:24.05:nix!:x64:systemd:bash' },

{ name: '18 void linux (xbps, runit, no VERSION_ID)', out: `N_NIX
k=Linux
r=6.6.58_1
m=x86_64
u=1000
s=/bin/bash
p=runit
N_FILE /etc/os-release
NAME="Void"
ID="void"
PRETTY_NAME="Void Linux"
DISTRIB_ID="void"

N_EOF
c=xbps-install
c=sudo
c=curl
N_END
`, expect: { distro: 'void', version: '', pm: 'xbps', pmSupported: true, init: 'runit' }, os: 'void::xbps:x64:runit:bash' },

{ name: '19 synology dsm 7.2 (no os-release, appliance)', out: `N_NIX
k=Linux
r=4.4.302+
m=x86_64
u=1026
s=/bin/sh
i=systemd
p=systemd
N_FILE /etc.defaults/VERSION
majorversion="7"
minorversion="2"
productversion="7.2.1"
buildnumber="69057"

N_EOF
c=sudo
c=curl
c=wget
c=systemctl
c=synopkg
N_END
`, expect: { family: 'linux', distro: 'synology', version: '7.2.1', pretty: 'Synology DSM 7.2.1', pm: 'unknown', pmSupported: false, pmWhy: 'appliance', platform: 'synology', shell: 'sh' }, os: 'synology:7.2.1:unknown!:x64:systemd:sh:synology' },

{ name: '20 fedora coreos (rpm-ostree: immutable)', out: `N_NIX
k=Linux
r=6.11.5-200.fc40.x86_64
m=x86_64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
NAME="Fedora Linux"
VERSION="40.20241019.3.0 (CoreOS)"
ID=fedora
VERSION_ID=40
PRETTY_NAME="Fedora CoreOS 40.20241019.3.0"
VARIANT="CoreOS"
VARIANT_ID=coreos

N_EOF
f=/run/ostree-booted
c=rpm-ostree
c=sudo
c=curl
c=systemctl
a=sudo
N_END
`, expect: { distro: 'fedora', version: '40', pm: 'dnf', pmFound: false, pmSupported: false, pmWhy: 'immutable' }, os: 'fedora:40:dnf!:x64:systemd:bash' },

{ name: '21 network device / forced command: nothing we sent came back', out: `bad command name exec (line 1 column 1)
`, expect: { ok: false, reason: 'no-shell', family: 'unknown', pm: 'unknown' }, os: '' },

{ name: '22 restricted bash: exec refused, the windows half ran as nonsense', out: `N_WIN
e=
N_END
`, expect: { ok: false, reason: 'no-shell', family: 'unknown' }, os: '' },

{ name: '23 cut off before the end (slow sudo, timeout): still usable, privilege unknown-ish', out: `motd without newline N_NIX
k=Linux
r=5.15.0-125-generic
m=x86_64
u=1000
s=/bin/bash
i=systemd
p=systemd
N_FILE /etc/os-release
ID=ubuntu
ID_LIKE=debian
VERSION_ID="22.04"
PRETTY_NAME="Ubuntu 22.04.5 LTS"

N_EOF
c=apt-get
c=sudo
`, expect: { ok: true, reason: 'partial', distro: 'ubuntu', version: '22.04', pm: 'apt', priv: 'sudo' }, os: 'ubuntu:22.04:apt:x64:systemd:bash' },

{ name: '24 git bash as the windows default shell (MSYS uname)', out: `N_NIX
k=MINGW64_NT-10.0-22631
r=3.5.4-0bc1222b.x86_64
m=x86_64
u=197609
s=/usr/bin/bash
c=winget
c=curl
N_END
`, expect: { family: 'windows', distro: 'windows', version: '10.0.22631', pm: 'winget', shell: 'bash', platform: 'msys' }, os: 'windows:10.0.22631:winget:x64:windows:bash:msys' },

{ name: '25 openwrt 25.12 (apk replaced opkg)', out: `N_NIX
k=Linux
r=6.12.48
m=aarch64
u=0
s=/bin/ash
p=procd
N_FILE /etc/os-release
NAME="OpenWrt"
VERSION="25.12.0"
ID="openwrt"
ID_LIKE="lede openwrt"
PRETTY_NAME="OpenWrt 25.12.0"
VERSION_ID="25.12.0"

N_EOF
c=apk
c=wget
N_END
`, expect: { distro: 'openwrt', version: '25.12.0', pm: 'apk', init: 'procd', priv: 'root' }, os: 'openwrt:25.12.0:apk:arm64:procd:ash' },

{ name: '26 truenas scale (debian underneath, apt switched off)', out: `N_NIX
k=Linux
r=6.6.44-production+truenas
m=x86_64
u=950
s=/usr/bin/zsh
i=systemd
p=systemd
N_FILE /etc/os-release
PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
VERSION_ID="12"
ID=debian

N_EOF
c=apt-get
c=sudo
c=curl
c=systemctl
c=midclt
N_END
`, expect: { distro: 'debian', pm: 'apt', pmFound: true, pmSupported: false, pmWhy: 'appliance', platform: 'truenas' }, os: 'debian:12:apt!:x64:systemd:zsh:truenas' },
];

// ---------------------------------------------------------------- the 26 answers

const N = 'SCM7f3a9c21';
const fill = text => text.replace(/\bN_/g, N + '_');
const sample = start => fill(SAMPLES.find(s => s.name.startsWith(start)).out);
const linuxFamily = { darwin: 'macos', linux: 'linux', freebsd: 'freebsd', openbsd: 'openbsd', netbsd: 'netbsd' };

test('there are 26 recorded answers, and each one is read as expected', () => {
  assert.strictEqual(SAMPLES.length, 26);
  for (const s of SAMPLES) {
    const got = p.parseProbe(fill(s.out), N);
    for (const [key, want] of Object.entries(s.expect)) {
      assert.deepStrictEqual(got[key], want, `${s.name}: ${key}`);
    }
    assert.strictEqual(p.encodeOs(got), s.os, `${s.name}: the stored value`);
  }
});

test('every usable answer survives being stored and read back', () => {
  for (const s of SAMPLES) {
    const got = p.parseProbe(fill(s.out), N);
    if (!got.ok) {
      assert.strictEqual(p.encodeOs(got), '', `${s.name}: a failed lookup stores nothing`);
      continue;
    }
    const info = p.toOsInfo(got);
    assert.deepStrictEqual(p.decodeOs(p.encodeOs(got)), info, s.name);
    assert.strictEqual(p.encodeOs(info), p.encodeOs(got), `${s.name}: the short form encodes the same`);
    assert.ok(/^[a-z0-9._+:!-]+$/.test(p.encodeOs(got)), `${s.name}: the value never needs quoting in the config file`);
  }
});

test('what is stored says nothing about who may become root, and holds no address or kernel build', () => {
  const got = p.parseProbe(sample('01'), N);
  assert.strictEqual(got.priv, 'sudo-nopasswd');
  assert.deepStrictEqual(Object.keys(p.toOsInfo(got)).sort(), ['arch', 'distro', 'family', 'init', 'platform', 'pm', 'pmSupported', 'shell', 'version']);
  assert.ok(!p.encodeOs(got).includes('sudo') && !p.encodeOs(got).includes('6.8.0'));
  const win = p.parseProbe(sample('15'), N);
  assert.strictEqual(win.version, '10.0.22631.4460');
  assert.strictEqual(p.toOsInfo(win).version, '10.0.22631', 'the Windows revision number is not kept');
});

test('a full answer has no reason, and details that are not in the stored value are still reported', () => {
  const ubuntu = p.parseProbe(sample('01'), N);
  assert.strictEqual(ubuntu.reason, '');
  assert.deepStrictEqual(ubuntu.tools, ['curl', 'wget']);
  assert.deepStrictEqual(ubuntu.idLike, ['debian']);
  assert.strictEqual(ubuntu.pmWhy, undefined);
  const mac = p.parseProbe(sample('12'), N);
  assert.strictEqual(mac.brew, '/opt/homebrew/bin/brew');
  assert.strictEqual(mac.pmSupported, true);
  const noBrew = p.parseProbe(sample('12').replace('b=/opt/homebrew/bin/brew\n', ''), N);
  assert.deepStrictEqual([noBrew.pm, noBrew.pmFound, noBrew.pmSupported, noBrew.pmWhy, noBrew.brew], ['brew', false, false, 'missing', undefined]);
  assert.strictEqual(p.encodeOs(noBrew), 'macos:15.1.1:brew!:arm64:launchd:zsh');
});

// ---------------------------------------------------------------- distro -> package manager

test('the package manager follows the system\'s own name, then what it is like, then what is installed', () => {
  const rows = [
    ['linuxmint', 'ubuntu debian', '22', ['apt-get'], 'apt'], ['pop', 'ubuntu debian', '22.04', ['apt-get'], 'apt'], ['kali', 'debian', '2024.3', ['apt-get'], 'apt'],
    ['raspbian', 'debian', '11', ['apt-get'], 'apt'], ['rhel', 'fedora', '9.4', ['dnf', 'yum'], 'dnf'], ['rhel', 'fedora', '7.9', ['yum'], 'yum'],
    ['almalinux', 'rhel centos fedora', '8.10', ['dnf', 'yum'], 'dnf'], ['ol', 'fedora', '7.9', ['yum'], 'yum'], ['ol', 'fedora', '9.4', ['dnf', 'yum'], 'dnf'],
    ['fedora', '', '41', ['dnf'], 'dnf'], ['centos', 'rhel fedora', '9', ['dnf', 'yum'], 'dnf'], ['sles', 'suse', '15.6', ['zypper'], 'zypper'],
    ['opensuse-tumbleweed', 'opensuse suse', '20241120', ['zypper'], 'zypper'], ['manjaro', 'arch', '24.1.2', ['pacman'], 'pacman'], ['endeavouros', 'arch', '', ['pacman'], 'pacman'],
    ['somethingnew', 'rhel fedora', '10', ['dnf'], 'dnf'], ['somethingnew', '', '1', ['zypper'], 'zypper'], ['somethingnew', '', '1', [], 'unknown'],
    ['openwrt', 'lede openwrt', '24.10.0', ['apk'], 'apk'], ['ubuntu', 'debian', '24.04', [], 'apt'],
  ];
  assert.strictEqual(rows.length, 20);
  for (const [id, like, version, have, want] of rows) {
    const got = p.pickLinuxPm(id, like.split(' ').filter(Boolean), version, new Set(have));
    assert.strictEqual(got.pm, want, `${id} ${version} with ${have.join(', ') || 'nothing'}`);
    assert.strictEqual(got.found, have.length > 0, `${id} ${version}: found`);
  }
});

test('Amazon Linux, CentOS and OpenWrt change their package manager with the version', () => {
  const pm = (id, like, version, have) => p.pickLinuxPm(id, like, version, new Set(have)).pm;
  assert.strictEqual(pm('amzn', ['centos', 'rhel', 'fedora'], '2', ['yum']), 'yum');
  assert.strictEqual(pm('amzn', ['rhel', 'fedora'], '2018.03', ['yum']), 'yum');
  assert.strictEqual(pm('amzn', ['fedora'], '2023', ['dnf', 'yum']), 'dnf');
  assert.strictEqual(pm('amzn', ['fedora'], '2027', ['dnf']), 'dnf');
  assert.strictEqual(pm('centos', ['rhel', 'fedora'], '7', ['yum']), 'yum');
  assert.strictEqual(pm('centos', ['rhel', 'fedora'], '8', ['yum']), 'yum', 'dnf is expected, but only yum is there');
  assert.strictEqual(pm('rhel', ['fedora'], '7.9', ['dnf']), 'dnf', 'yum is expected, but only dnf is there');
  assert.strictEqual(pm('openwrt', ['lede', 'openwrt'], '23.05.3', ['opkg']), 'opkg');
  assert.strictEqual(pm('openwrt', ['lede', 'openwrt'], '25.12.0', ['apk']), 'apk');
  assert.strictEqual(pm('openwrt', ['lede', 'openwrt'], '25.12.0', []), 'apk');
  for (const id of ['devuan', 'elementary', 'zorin', 'neon', 'parrot', 'deepin', 'armbian']) {
    assert.strictEqual(pm(id, [], '1', ['apt-get']), 'apt', id);
  }
  for (const id of ['archarm', 'cachyos', 'garuda', 'artix']) {
    assert.strictEqual(pm(id, [], '', ['pacman']), 'pacman', id);
  }
  for (const id of ['opensuse-slowroll', 'sled', 'sles_sap']) {
    assert.strictEqual(pm(id, [], '15', ['zypper']), 'zypper', id);
  }
  assert.strictEqual(pm('postmarketos', ['alpine'], '24.06', ['apk']), 'apk');
  assert.strictEqual(pm('scientific', ['rhel', 'centos', 'fedora'], '7.9', ['yum']), 'yum');
  assert.strictEqual(pm('cloudlinux', ['rhel', 'fedora', 'centos'], '8.10', ['dnf', 'yum']), 'dnf');
});

test('os-release files are read, never run: quotes come off, comments are skipped, nothing is expanded', () => {
  const kv = p.parseOsRelease('# a comment\nID=ubuntu\nNAME="Ubuntu"\nPRETTY_NAME="A \\"quoted\\" \\$name"\nX=\'single $HOME\'\nEMPTY=\nnot a pair\n  VERSION_ID="24.04"  \r\nCMD="$(touch /tmp/x)"\n');
  assert.deepStrictEqual(kv, { ID: 'ubuntu', NAME: 'Ubuntu', PRETTY_NAME: 'A "quoted" $name', X: 'single $HOME', EMPTY: '', VERSION_ID: '24.04', CMD: '$(touch /tmp/x)' });
});

// ---------------------------------------------------------------- noise, cut-off answers, look-alikes

test('greetings before the answer and anything after it are ignored', () => {
  const clean = p.parseProbe(sample('06'), N);
  const noisy = p.parseProbe('Welcome!\r\nk=FreeBSD\nc=apk\n\x1b[1;32mhave a nice day\x1b[0m\n' + sample('06') + 'k=Darwin\nc=apt-get\ngoodbye\n', N);
  assert.deepStrictEqual(noisy, clean);
});

test('colour codes and a window-title code around the markers do not hide them', () => {
  const coloured = '\x1b]0;deploy@store-web-1\x07\x1b[32m' + sample('09').replace(/\n/g, '\x1b[0m\n');
  assert.deepStrictEqual(p.parseProbe(coloured, N), p.parseProbe(sample('09'), N));
  assert.strictEqual(p.hasEnd(coloured, N), true);
});

test('markers with another random word are not ours: a banner cannot imitate the answer', () => {
  const other = 'SCM000000000000';
  const fake = `${other}_NIX\nk=Linux\nu=0\nc=apt-get\n${other}_END\n`;
  assert.strictEqual(p.parseProbe(fake, N).reason, 'no-shell');
  assert.strictEqual(p.hasEnd(fake, N), false);
  const both = p.parseProbe(fake + sample('13'), N);
  assert.strictEqual(both.family, 'freebsd');
  // a faked end marker of another run does not end ours either
  const early = sample('13').replace(`${N}_END`, `${other}_END\nc=sudo\n${N}_END`);
  assert.strictEqual(p.parseProbe(early, N).priv, 'root');
  assert.strictEqual(p.parseProbe(early, N).reason, '');
});

test('text inside a printed file cannot pass for an answer line', () => {
  const tricky = sample('02').replace('ID=debian\n', 'ID=debian\nk=Darwin\nu=1\nc=brew\nf=/etc/NIXOS\n');
  const got = p.parseProbe(tricky, N);
  assert.deepStrictEqual([got.family, got.distro, got.pm, got.pmSupported, got.priv], ['linux', 'debian', 'apt', true, 'root']);
});

test('hasEnd is true only when the end marker of this answer has arrived', () => {
  const full = sample('01');
  assert.strictEqual(p.hasEnd(full, N), true);
  assert.strictEqual(p.hasEnd(full.slice(0, full.indexOf(`${N}_END`)), N), false);
  assert.strictEqual(p.hasEnd(full.trimEnd(), N), true, 'the last newline may still be on its way');
  assert.strictEqual(p.hasEnd(`${N}_END\n`, N), false, 'an end without a beginning is not an answer');
  assert.strictEqual(p.hasEnd(`echo ${N}_NIX; echo ${N}_END\n`, N), false, 'the command echoed back on one line is not an answer');
  assert.strictEqual(p.hasEnd('', N), false);
  assert.strictEqual(p.hasEnd(full, ''), false);
  assert.strictEqual(p.hasEnd(sample('15'), N), true, 'Windows line ends');
  assert.strictEqual(p.hasEnd(sample('22'), N), true, 'a refused exec ends too; reading it then says no-shell');
});

test('an answer that grows chunk by chunk is never read wrongly on the way', () => {
  const full = sample('01');
  const want = p.parseProbe(full, N);
  let ended = 0;
  for (let cut = 0; cut <= full.length; cut++) {
    const part = full.slice(0, cut);
    const got = p.parseProbe(part, N);
    if (p.hasEnd(part, N)) {
      ended++;
      assert.deepStrictEqual(got, want);
    } else if (got.ok) {
      assert.strictEqual(got.reason, 'partial');
      assert.strictEqual(got.pm, 'apt');
      assert.strictEqual(got.pmFound, true, 'a usable cut-off answer never says a manager is missing');
    } else {
      assert.strictEqual(p.encodeOs(got), '');
    }
  }
  assert.ok(ended > 0);
});

test('cut off during the sudo check: everything else is known, and "no sudo" is believed', () => {
  // the probe prints z=1 when its lists are complete; only the slow sudo question comes after it
  const cut = fill('N_NIX\nk=Linux\nr=6.1.0\nm=x86_64\nu=1000\ns=/bin/sh\np=init\nN_FILE /etc/os-release\nID=alpine\nVERSION_ID=3.20.3\n\nN_EOF\nc=apk\nc=wget\nc=rc-service\nz=1\n');
  const got = p.parseProbe(cut, N);
  assert.deepStrictEqual([got.ok, got.reason, got.pm, got.priv, got.init], [true, 'partial', 'apk', 'none', 'openrc']);
  const syno = p.parseProbe(sample('19').replace(`${N}_END\n`, 'z=1\n'), N);
  assert.deepStrictEqual([syno.ok, syno.reason, syno.pmWhy, p.encodeOs(syno)], [true, 'partial', 'appliance', 'synology:7.2.1:unknown!:x64:systemd:sh:synology']);
});

test('cut off before the list of programs was complete: nothing is stored as "missing"', () => {
  const head = fill('N_NIX\nk=Linux\nr=5.15.0-125-generic\nm=x86_64\nu=1000\ns=/bin/bash\ni=systemd\np=systemd\nN_FILE /etc/os-release\nID=ubuntu\nID_LIKE=debian\nVERSION_ID="22.04"\n\nN_EOF\n');
  const early = p.parseProbe(head, N);
  assert.deepStrictEqual([early.ok, early.reason, early.distro, early.pm, early.pmFound], [false, 'partial', 'ubuntu', 'apt', false]);
  assert.strictEqual(p.encodeOs(early), '', 'apt! must not be written for a server whose apt was simply not seen yet');
  const seen = p.parseProbe(head + 'c=apt-get\n', N);
  assert.deepStrictEqual([seen.ok, seen.pm, seen.pmSupported, seen.priv], [true, 'apt', true, 'unknown']);
  const inFile = p.parseProbe(fill('N_NIX\nk=Linux\nu=0\nN_FILE /etc/os-release\nID=debian\nVERSION_'), N);
  assert.deepStrictEqual([inFile.ok, inFile.distro, inFile.priv], [false, 'debian', 'root']);
  const mac = p.parseProbe(fill('N_NIX\nk=Darwin\nr=24.1.0\nm=arm64\nu=501\ns=/bin/zsh\nv=15.1.1\nc=sudo\n'), N);
  assert.deepStrictEqual([mac.ok, mac.family], [false, 'macos'], 'Homebrew is looked for last');
});

test('a Windows answer that was cut off is used once the package managers have been listed', () => {
  const full = sample('16');
  const noGroups = full.slice(0, full.indexOf('GRUPPEN'));
  const early = p.parseProbe(full.slice(0, full.indexOf('C:\\ProgramData')), N);
  assert.deepStrictEqual([early.ok, early.reason, early.family, early.priv], [false, 'partial', 'windows', 'unknown']);
  const some = p.parseProbe(noGroups, N);
  assert.deepStrictEqual([some.ok, some.reason, some.pm, some.priv, some.shell], [true, 'partial', 'choco', 'unknown', 'powershell']);
  const bare = p.parseProbe(sample('15').replace(/^C:.*winget\.exe\r\n/m, 'INFO: Could not find files for the given pattern(s).\r\n'), N);
  assert.deepStrictEqual([bare.ok, bare.pm, bare.pmSupported, bare.pmWhy, p.encodeOs(bare)], [true, 'unknown', false, 'missing', 'windows:10.0.22631:unknown!:x64:windows:cmd']);
});

test('Windows details: pwsh, a 32-bit shell on a 64-bit machine, ARM, and the name by build number', () => {
  const win = (lines) => p.parseProbe(fill(['N_WIN', ...lines, 'N_END', ''].join('\r\n')), N);
  const core = win(['e=Core', 'Microsoft Windows [Version 10.0.26100.2314]', 'PROCESSOR_ARCHITECTURE=x86', 'PROCESSOR_ARCHITEW6432=AMD64', 'C:\\Users\\dev\\scoop\\shims\\scoop.cmd', 'S-1-16-16384']);
  assert.deepStrictEqual([core.shell, core.arch, core.pm, core.priv, core.pretty], ['pwsh', 'x64', 'scoop', 'admin', 'Windows 11 / Windows Server 2025 (10.0.26100.2314)']);
  const arm = win(['Microsoft Windows [Version 10.0.19045.5131]', 'PROCESSOR_ARCHITECTURE=ARM64', 'C:\\x\\choco.exe', 'C:\\y\\winget.exe', 'S-1-16-8192']);
  assert.deepStrictEqual([arm.arch, arm.pm, arm.priv, arm.pretty, arm.shell], ['arm64', 'winget', 'user', 'Windows 10 (10.0.19045.5131)', 'cmd']);
  assert.strictEqual(win(['Microsoft Windows [版本 10.0.17763.6532]', 'PROCESSOR_ARCHITECTURE=AMD64']).pretty, 'Windows Server 2019 / Windows 10 (10.0.17763.6532)');
});

test('other systems and platforms are told apart', () => {
  const nix = (lines) => p.parseProbe(fill(['N_NIX', ...lines, 'N_END', ''].join('\n')), N);
  const osr = (text) => ['N_FILE /etc/os-release', ...text, '', 'N_EOF'];
  const sun = nix(['k=SunOS', 'r=5.11', 'm=i86pc', 'u=100', 's=/usr/bin/ksh93', 'c=sudo']);
  assert.deepStrictEqual([sun.ok, sun.family, sun.distro, sun.pm, sun.pmSupported, sun.shell], [true, 'unknown', 'sunos', 'unknown', false, 'ksh']);
  assert.strictEqual(p.encodeOs(sun), 'sunos:5.11:unknown!:i86pc::ksh');
  assert.strictEqual(p.decodeOs(p.encodeOs(sun)).family, 'unknown', 'a system that is not Linux is not taken for Linux when read back');
  const wsl = nix(['k=Linux', 'r=5.15.167.4-microsoft-standard-WSL2', 'm=x86_64', 'u=1000', 's=/bin/bash', 'i=systemd', ...osr(['ID=ubuntu', 'VERSION_ID="24.04"']), 'c=apt-get']);
  assert.strictEqual(wsl.platform, 'wsl');
  const docker = nix(['k=Linux', 'r=6.8.0', 'm=aarch64', 'u=0', 's=', 'p=node', ...osr(['ID=alpine', 'VERSION_ID=3.20.3']), 'f=/.dockerenv', 'c=apk']);
  assert.deepStrictEqual([docker.platform, docker.init, docker.shell, docker.priv], ['container', 'none', 'unknown', 'root']);
  assert.strictEqual(p.encodeOs(docker), 'alpine:3.20.3:apk:arm64:none::container');
  const unraid = nix(['k=Linux', 'r=6.1.106-Unraid', 'm=x86_64', 'u=0', 's=/bin/bash', 'p=init', ...osr(['ID=slackware', 'VERSION_ID=15.0']), 'N_FILE /etc/unraid-version', 'version="6.12.13"', '', 'N_EOF']);
  assert.deepStrictEqual([unraid.platform, unraid.version, unraid.pretty, unraid.pmSupported, unraid.pmWhy], ['unraid', '6.12.13', 'Unraid 6.12.13', false, 'appliance']);
  const netbsd = nix(['k=NetBSD', 'r=10.0', 'm=amd64', 'u=1000', 's=/bin/sh', 'c=pkg_add', 'c=pkgin']);
  assert.deepStrictEqual([netbsd.family, netbsd.pm, netbsd.version, p.encodeOs(netbsd)], ['netbsd', 'pkgin', '10.0', 'netbsd:10.0:pkgin:x64:rc:sh']);
  const core = nix(['k=FreeBSD', 'r=13.1-RELEASE-p9', 'm=amd64', 'u=0', 's=/bin/csh', 'c=pkg', 'c=midclt']);
  assert.deepStrictEqual([core.platform, core.pm, core.pmSupported, core.pmWhy, core.version], ['truenas', 'pkg', false, 'appliance', '13.1']);
  const micro = nix(['k=Linux', 'r=6.4.0', 'm=x86_64', 'u=0', 's=/bin/bash', 'i=systemd', ...osr(['ID="opensuse-microos"', 'ID_LIKE="suse opensuse opensuse-tumbleweed"', 'VERSION_ID="20241120"']), 'c=zypper', 'c=transactional-update']);
  assert.deepStrictEqual([micro.pm, micro.pmFound, micro.pmSupported, micro.pmWhy], ['zypper', true, false, 'immutable']);
  const usrLib = nix(['k=Linux', 'r=6.1.0', 'm=riscv64', 'u=1000', 's=/usr/bin/nu', 'i=systemd', 'N_FILE /usr/lib/os-release', 'ID=debian', 'VERSION_ID="13"', '', 'N_EOF', 'c=apt-get']);
  assert.deepStrictEqual([usrLib.distro, usrLib.arch, usrLib.shell, usrLib.priv], ['debian', 'riscv64', 'other', 'none']);
  const first = nix(['k=Linux', 'k=Darwin', 'u=0', 'u=1000', 's=/bin/bash', ...osr(['ID=debian']), 'c=apt-get']);
  assert.deepStrictEqual([first.family, first.priv], ['linux', 'root'], 'the first value of a line that is sent once wins');
});

test('output that is not ours never throws', () => {
  for (const out of ['', '\n\n', 'Connection closed.', `${N}_NIX`, `${N}_NIX\n${N}_END\n`, `${N}_WIN\n${N}_END\n`, `${N}_NIX\n${N}_FILE /etc/os-release\n`, '\x00\x01\x02', `x${N}_END\n${N}_NIX\n`]) {
    const got = p.parseProbe(out, N);
    assert.strictEqual(got.ok, false, JSON.stringify(out));
    assert.strictEqual(p.encodeOs(got), '');
  }
  assert.strictEqual(p.parseProbe(undefined, N).reason, 'no-shell');
  assert.strictEqual(p.parseProbe(sample('01'), '').reason, 'no-shell');
});

// ---------------------------------------------------------------- the stored value

test('decoding accepts the short three-field form and hand-written values', () => {
  assert.deepStrictEqual(p.decodeOs('ubuntu:24.04:apt'), { family: 'linux', distro: 'ubuntu', version: '24.04', pm: 'apt', pmSupported: true, arch: '', init: '', shell: '', platform: '' });
  assert.deepStrictEqual(p.decodeOs('  Ubuntu:24.04:APT:x64 '), { family: 'linux', distro: 'ubuntu', version: '24.04', pm: 'apt', pmSupported: true, arch: 'x64', init: '', shell: '', platform: '' });
  assert.deepStrictEqual(p.decodeOs('void::xbps:x64:runit:bash'), { family: 'linux', distro: 'void', version: '', pm: 'xbps', pmSupported: true, arch: 'x64', init: 'runit', shell: 'bash', platform: '' });
  assert.strictEqual(p.decodeOs('debian:12:apt-get').pm, 'apt');
  assert.strictEqual(p.decodeOs('macos:15.1:homebrew').pm, 'brew');
  assert.deepStrictEqual([p.decodeOs('debian:12:apt!').pm, p.decodeOs('debian:12:apt!').pmSupported], ['apt', false]);
  assert.deepStrictEqual([p.decodeOs('debian:12:futurepm').pm, p.decodeOs('debian:12:futurepm').pmSupported], ['unknown', false], 'a manager a newer version wrote');
  assert.deepStrictEqual([p.decodeOs('linux::').pm, p.decodeOs('linux::').pmSupported], ['unknown', false]);
  assert.strictEqual(p.decodeOs('debian:12:apt:x64:systemd:bash:proxmox:later:fields').platform, 'proxmox', 'fields a newer version added are skipped');
});

test('decoding works out the family from the name, then from the package manager', () => {
  const family = v => p.decodeOs(v).family;
  assert.strictEqual(family('macos:15.1:brew'), 'macos');
  assert.strictEqual(family('windows:10.0.22631:winget'), 'windows');
  assert.strictEqual(family('freebsd:14.1:pkg'), 'freebsd');
  assert.strictEqual(family('truenas:13.0:pkg!'), 'freebsd');
  assert.strictEqual(family('openbsd:7.6:pkg_add'), 'openbsd');
  assert.strictEqual(family('netbsd:10.0:pkg_add'), 'netbsd', 'the name comes before the manager');
  assert.strictEqual(family('something:1:pkgin'), 'netbsd');
  assert.strictEqual(family('alpine:3.20.3:apk'), 'linux');
  assert.strictEqual(family('synology:7.2.1:unknown!'), 'linux');
  assert.strictEqual(family('aix:7.3:unknown!'), 'unknown');
  assert.strictEqual(family('os390:27.00:unknown!'), 'unknown', 'uname says OS/390; the slash is not stored');
  assert.strictEqual(family('windows_nt:10.0:unknown!'), 'unknown', 'a busybox shell on Windows is not Linux');
});

test('decoding gives undefined for anything that does not have the shape', () => {
  for (const bad of [undefined, '', 'ubuntu', 'ubuntu:24.04', ':24.04:apt', 'ubu ntu:24.04:apt', 'ubuntu:24.04:apt:x64;rm', 'ubuntu:"24.04":apt', 'ubuntu:24.04:a!pt', '1', 'true', '-x:1:apt', 'ubuntu:24.04:apt:x64:sys temd', 'a'.repeat(41) + ':1:apt', 'ubuntu:$(id):apt', 42, null, {}]) {
    assert.strictEqual(p.decodeOs(bad), undefined, JSON.stringify(bad));
  }
});

test('encoding cleans what it is given and drops empty fields at the end only', () => {
  const info = { family: 'linux', distro: 'Weird OS!', version: '1.0 (beta)', pm: 'apt', pmSupported: true, arch: '', init: 'unknown', shell: 'bash', platform: '' };
  assert.strictEqual(p.encodeOs(info), 'weirdos:1.0beta:apt:::bash');
  assert.strictEqual(p.encodeOs({ ...info, shell: '' }), 'weirdos:1.0beta:apt');
  assert.strictEqual(p.encodeOs({ ...info, distro: '"" ' }), '', 'no name, nothing to store');
  assert.strictEqual(p.encodeOs({ ...info, pm: 'unknown', pmSupported: true, shell: '' }), 'weirdos:1.0beta:unknown!');
  assert.strictEqual(p.encodeOs({ ...info, family: 'windows', distro: 'windows', version: '10.0.22631.4460', pm: 'winget', shell: 'cmd', init: 'windows' }), 'windows:10.0.22631:winget::windows:cmd');
  assert.strictEqual(p.encodeOs({ ok: false, reason: 'no-shell', ...info }), '');
  // a name that begins with a dash or a dot would be stored and then refused when read back
  for (const odd of ['-weird', '.weird', '_-.weird', ' "-Weird']) {
    assert.strictEqual(p.encodeOs({ ...info, distro: odd, shell: '' }), 'weird:1.0beta:apt', JSON.stringify(odd));
    assert.strictEqual(p.toOsInfo({ ...info, ok: true, distro: odd }).distro, 'weird');
  }
  assert.strictEqual(p.encodeOs({ ...info, distro: '-.-' }), '');
});

test('a system that is neither Linux nor a known family reads back the way it was found', () => {
  const nix = (k) => p.parseProbe(fill(['N_NIX', `k=${k}`, 'r=27.00', 'm=2964', 'u=100', 's=/bin/sh', 'N_END', ''].join('\n')), N);
  for (const k of ['OS/390', 'Windows_NT', 'SunOS', 'AIX', 'HP-UX']) {
    const got = nix(k);
    assert.deepStrictEqual([got.ok, got.family], [true, 'unknown'], k);
    assert.deepStrictEqual(p.decodeOs(p.encodeOs(got)), p.toOsInfo(got), k);
  }
  const odd = p.parseProbe(fill('N_NIX\nk=Linux\nr=6.1.0\nm=x86_64\nu=0\ns=/bin/sh\nN_FILE /etc/os-release\nID=-odd\nVERSION_ID=1\n\nN_EOF\nc=apt-get\nN_END\n'), N);
  assert.strictEqual(p.encodeOs(odd), 'odd:1:apt:x64::sh');
  assert.deepStrictEqual(p.decodeOs(p.encodeOs(odd)), p.toOsInfo(odd));
});

// ---------------------------------------------------------------- names for people

test('the label is the name people use, with a short version', () => {
  const label = v => p.osLabel(p.decodeOs(v));
  const rows = {
    'ubuntu:24.04:apt:x64:systemd:bash': 'Ubuntu 24.04',
    'debian:12:apt': 'Debian 12',
    'rocky:9.4:dnf': 'Rocky Linux 9.4',
    'almalinux:8.10:dnf': 'AlmaLinux 8.10',
    'macos:15.1.1:brew:arm64:launchd:zsh': 'macOS 15.1',
    'windows:10.0.22631:winget:x64:windows:cmd': 'Windows 11',
    'windows:10.0.20348:choco:x64:windows:powershell': 'Windows Server 2022',
    'windows:10.0.19045:winget': 'Windows 10',
    'windows::winget::windows': 'Windows',
    'windows::choco::windows:powershell': 'Windows',
    'linux::apt::systemd': 'Linux',
    'alpine:3.20.3:apk:x64:openrc:ash': 'Alpine 3.20',
    'debian:12:apt:arm64:systemd:bash:raspberrypi': 'Raspberry Pi OS 12',
    'raspbian:11:apt:arm': 'Raspberry Pi OS 11',
    'debian:12:apt:x64:systemd:bash:proxmox': 'Debian 12 (Proxmox VE)',
    'debian:12:apt!:x64:systemd:zsh:truenas': 'Debian 12 (TrueNAS)',
    'amzn:2:yum': 'Amazon Linux 2',
    'amzn:2023:dnf': 'Amazon Linux 2023',
    'centos:7:yum': 'CentOS 7',
    'rhel:9.4:dnf': 'RHEL 9.4',
    'fedora:41:dnf': 'Fedora 41',
    'ol:9.4:dnf': 'Oracle Linux 9.4',
    'opensuse-leap:15.6:zypper': 'openSUSE Leap 15.6',
    'sles:15.6:zypper': 'SLES 15.6',
    'arch:rolling:pacman': 'Arch Linux',
    'manjaro:24.1.2:pacman': 'Manjaro 24.1',
    'void::xbps': 'Void Linux',
    'nixos:24.05:nix!': 'NixOS 24.05',
    'openwrt:23.05.3:opkg:mips:procd:ash': 'OpenWrt 23.05',
    'linuxmint:22:apt': 'Linux Mint 22',
    'pop:22.04:apt': 'Pop!_OS 22.04',
    'kali:2024.3:apt': 'Kali Linux 2024.3',
    'freebsd:14.1:pkg:x64:rc:csh': 'FreeBSD 14.1',
    'openbsd:7.6:pkg_add': 'OpenBSD 7.6',
    'synology:7.2.1:unknown!:x64:systemd:sh:synology': 'Synology DSM 7.2',
    'slackware:6.12.13:unknown!:x64:sysvinit:bash:unraid': 'Unraid 6.12',
    'ubuntu:24.04:apt:x64:systemd:bash:wsl': 'Ubuntu 24.04 (WSL)',
    'alpine:3.20.3:apk:arm64:none::container': 'Alpine 3.20 (container)',
    'windows:10.0.22631:winget:x64:windows:bash:msys': 'Windows 11 (Git Bash)',
    'somethingnew:3:dnf': 'Somethingnew 3',
    'linux::unknown!': 'Linux',
  };
  for (const [value, want] of Object.entries(rows)) {
    assert.strictEqual(label(value), want, value);
  }
});

test('every system the package-manager table knows has a proper name', () => {
  const ids = ['ubuntu', 'debian', 'raspbian', 'linuxmint', 'pop', 'kali', 'rhel', 'centos', 'rocky', 'almalinux', 'fedora', 'amzn', 'ol', 'opensuse-leap', 'opensuse-tumbleweed', 'sles',
    'arch', 'manjaro', 'alpine', 'void', 'nixos', 'openwrt', 'devuan', 'elementary', 'zorin', 'neon', 'parrot', 'deepin', 'armbian', 'scientific', 'eurolinux', 'cloudlinux', 'virtuozzo',
    'opensuse-slowroll', 'sled', 'sles_sap', 'archarm', 'endeavouros', 'cachyos', 'garuda', 'artix', 'postmarketos', 'macos', 'windows', 'freebsd', 'openbsd', 'netbsd', 'synology'];
  for (const id of ids) {
    const label = p.osLabel(p.decodeOs(`${id}::unknown`));
    assert.ok(label.length > 1 && !/[-_]/.test(label.replace('Pop!_OS', '')), `${id} -> ${label}`);
  }
  assert.strictEqual(p.osLabel(p.decodeOs('sles_sap:15.6:zypper')), 'SLES for SAP 15.6');
});

test('the detail line adds the package manager and the processor type', () => {
  assert.strictEqual(p.osDetail(p.decodeOs('ubuntu:24.04:apt:x64:systemd:bash')), 'Ubuntu 24.04 · apt · x64');
  assert.strictEqual(p.osDetail(p.decodeOs('ubuntu:24.04:apt')), 'Ubuntu 24.04 · apt');
  assert.strictEqual(p.osDetail(p.decodeOs('synology:7.2.1:unknown!:x64')), 'Synology DSM 7.2 · x64');
  assert.strictEqual(p.osDetail(p.toOsInfo(p.parseProbe(sample('12'), N))), 'macOS 15.1 · brew · arm64');
});

test('the systems offered by Set System… are valid stored values with the right family and manager', () => {
  const t = require('../out/scriptTypes');
  const seen = new Set();
  for (const m of p.MANUAL_SYSTEMS) {
    const info = p.decodeOs(m.value);
    assert.ok(info, m.label);
    assert.strictEqual(p.encodeOs(info), m.value, `${m.label}: written in its canonical form`);
    assert.ok(info.pmSupported && t.PACKAGE_MANAGERS.includes(info.pm) && info.pm !== 'unknown', m.label);
    assert.ok(info.init, `${m.label}: says how services are run`);
    assert.ok(/\(.+\)$/.test(m.label), `${m.label}: names the package manager`);
    assert.ok(!seen.has(m.value) && !seen.has(m.label), `${m.label}: listed once`);
    seen.add(m.value).add(m.label);
    // `linux` is "some system built on Debian or Ubuntu": the name alone says nothing about its manager
    if (info.family === 'linux' && info.distro !== 'linux') {
      assert.strictEqual(p.pickLinuxPm(info.distro, [], info.version, new Set()).pm, info.pm, `${m.label}: the manager this system really uses`);
    }
    assert.strictEqual(info.shell, '', `${m.label}: the login shell cannot be known from a list`);
  }
  const pms = new Set(p.MANUAL_SYSTEMS.map(m => p.decodeOs(m.value).pm));
  for (const pm of ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'brew', 'pkg', 'winget']) {
    assert.ok(pms.has(pm), `a choice for ${pm}`);
  }
  const families = new Set(p.MANUAL_SYSTEMS.map(m => p.decodeOs(m.value).family));
  assert.deepStrictEqual([...families].sort(), ['freebsd', 'linux', 'macos', 'openbsd', 'windows']);
});

test('a Windows server set by hand is not taken for one that starts PowerShell', () => {
  const e = require('../out/scriptEngine');
  const windows = p.MANUAL_SYSTEMS.map(m => ({ m, info: p.decodeOs(m.value) })).filter(x => x.info.family === 'windows');
  assert.strictEqual(windows.length, 2);
  for (const { m, info } of windows) {
    assert.ok(!/powershell|cmd/i.test(m.label + m.value), `${m.label}: says nothing about the shell`);
    assert.strictEqual(info.init, 'windows', m.label);
    // cmd.exe is the default: a PowerShell line must not be typed into it as it is, and its shorter limit counts
    assert.notStrictEqual(e.sessionLine('Get-Service sshd', { family: info.family, shell: info.shell }), 'Get-Service sshd', m.label);
    assert.strictEqual(e.lineTooLong('x'.repeat(9000), 'linux', info), true, m.label);
  }
  // a server that was looked up and does start PowerShell keeps both
  const found = p.decodeOs('windows:10.0.20348:choco:x64:windows:powershell');
  assert.strictEqual(e.sessionLine('Get-Service sshd', { family: found.family, shell: found.shell }), 'Get-Service sshd');
  assert.strictEqual(e.lineTooLong('x'.repeat(9000), 'linux', found), false);
});

test('Set System… names each system as the server would name itself, never the one it is built on', () => {
  // what these say in their own os-release (ID); a 64-bit Raspberry Pi OS and Proxmox VE say `debian`
  const ids = {
    'Linux Mint': 'linuxmint', 'Pop!_OS': 'pop', Kali: 'kali', 'Raspberry Pi OS 32-bit': 'raspbian', 'Zorin': 'zorin', elementary: 'elementary', 'KDE neon': 'neon',
    Devuan: 'devuan', Parrot: 'parrot', Armbian: 'armbian', Kubuntu: 'ubuntu', Xubuntu: 'ubuntu', 'Proxmox VE': 'debian', '64-bit Raspberry Pi OS': 'debian',
  };
  const named = new Set();
  for (const m of p.MANUAL_SYSTEMS) {
    const info = p.decodeOs(m.value);
    for (const [name, id] of Object.entries(ids)) {
      if (`${m.label} ${m.detail ?? ''}`.includes(name)) {
        named.add(name);
        // `linux` is nobody's name: it gets no recipe that is written for one system only
        assert.ok(info.distro === id || info.distro === 'linux', `${m.label} names ${name}, which calls itself ${id}, but stores ${info.distro}`);
        assert.strictEqual(info.pm, 'apt', m.label);
      }
    }
  }
  for (const name of ['Linux Mint', 'Pop!_OS', 'Kali', 'Raspberry Pi OS 32-bit']) {
    assert.ok(named.has(name), `${name} can be chosen`);
  }
  const by = v => p.MANUAL_SYSTEMS.filter(m => m.value === v);
  assert.strictEqual(by('linux::apt::systemd').length, 1, 'one choice for every other system built on Debian or Ubuntu');
  assert.strictEqual(p.osDetail(p.decodeOs('linuxmint::apt::systemd')), 'Linux Mint · apt');

  // the catalog: a recipe for named systems only must not reach a system that is merely built on one of them
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'catalog.json'), 'utf8'));
  const only = catalog.apps.flatMap(a => (a.variants ?? []).filter(v => v.os && v.os.length).map(v => ({ app: a.id, v })));
  assert.ok(only.length > 5, 'the catalog has recipes for named systems');
  const reach = distro => only.filter(x => x.v.pm.includes('apt') && x.v.os.includes(distro)).map(x => `${x.app}/${x.v.id}`);
  assert.ok(reach('ubuntu').length > 0 && reach('debian').length > 0);
  for (const distro of ['linux', 'linuxmint', 'pop', 'kali']) {
    assert.deepStrictEqual(reach(distro), [], `${distro}: only the system's own packages`);
  }
});

// ---------------------------------------------------------------- the command and how it is sent

test('the command is one line that no shell on the way can misread', () => {
  const probe = p.buildProbe(N);
  assert.ok(!/[\n\r]/.test(probe), 'one line');
  assert.ok(probe.length < 2000, 'short enough for an old csh and for a Windows command line');
  assert.ok(!/["%^\\]/.test(probe), 'nothing Windows, PowerShell or node would have to escape');
  const m = /^exec sh -c '([^']*)' ; ([^#]*) #& (.*)$/.exec(probe);
  assert.ok(m, 'exec sh -c \'…\' ; <PowerShell half> #& <cmd half>');
  assert.ok(!/['"&|<>^%\\]/.test(m[1]), 'the sh part holds nothing cmd.exe would act on');
  assert.ok(!/['"&|<>^%\\(){}`@,]/.test(m[2]), 'the PowerShell part is bare words and semicolons');
  assert.ok(m[1].startsWith(`echo ${N}_NIX; `) && m[1].endsWith(`; echo ${N}_END`));
  assert.ok(m[2].startsWith(`echo ${N}_WIN ; echo e=$PSEdition ; `) && m[2].endsWith(` ; echo ${N}_END`));
  assert.strictEqual(m[3], `echo ${N}_WIN & cmd /c ver & cmd /c set PROCESSOR_ARCHITE & where.exe winget choco scoop & whoami /groups & echo ${N}_END`);
});

test('the command only reads: no sudo -S, nothing written, no host-key or password handling', () => {
  const probe = p.buildProbe(N);
  assert.ok(!/sudo -S|StrictHostKeyChecking|askpass|\brm\b|\bmv\b|\btee\b|mkdir|touch|chmod|https?:/.test(probe));
  assert.ok(probe.includes('sudo -n -l true') && probe.indexOf('sudo -n -l true') < probe.indexOf('sudo -n true'), 'the quiet question first');
  assert.ok(probe.indexOf('echo z=1') < probe.indexOf('sudo -n'), 'the lists are closed before the slow sudo question');
  const quiet = p.buildProbe(N, { sudo: false });
  assert.ok(!quiet.includes('sudo -n'), 'sudo is not asked anything when the check is switched off');
  assert.ok(quiet.includes(' sudo doas '), 'but its presence is still noted');
  assert.strictEqual(p.buildProbe(N, {}), probe);
  assert.strictEqual(p.buildProbe(N, { sudo: true }), probe);
});

test('a random word that could break out of the command is refused', () => {
  for (const bad of ['', 'short', '7startsWithDigit', 'has space1', 'semi;colon12', 'quote\'12345', 'back`tick123', 'dollar$12345', 'amp&ersand12', 'pipe|pipe1234', 'new\nline1234', 'under_score12', 'x'.repeat(33), 'café12345']) {
    assert.throws(() => p.buildProbe(bad), /bad nonce/, JSON.stringify(bad));
  }
  assert.doesNotThrow(() => p.buildProbe('Abcdefg1'));
  assert.doesNotThrow(() => p.buildProbe('x'.repeat(32)));
});

test('the guard refuses each character a shell on the way would act on', () => {
  for (const ch of ['\'', '"', '&', '|', '<', '>', '^', '%', '\\', '\n', '\r']) {
    assert.throws(() => p.checkProbePart('sh', `echo a${ch}b`), /forbidden character in the sh part/, JSON.stringify(ch));
    assert.throws(() => p.checkProbePart('ps', `echo a${ch}b`), /forbidden character in the ps part/, JSON.stringify(ch));
  }
  for (const ch of ['(', ')', '{', '}', '`', '@', ',']) {
    assert.throws(() => p.checkProbePart('ps', `echo a${ch}b`), /forbidden character in the ps part/, JSON.stringify(ch));
  }
  assert.doesNotThrow(() => p.checkProbePart('sh', 'x=`id -u`; if [ x$x != x0 ]; then echo u=$x; fi'));
  assert.doesNotThrow(() => p.checkProbePart('ps', 'echo e=$PSEdition ; cmd /c ver'));
});

test('a new random word is fresh every time and always fits the command', () => {
  const words = new Set();
  for (let i = 0; i < 200; i++) {
    const w = p.newNonce();
    assert.ok(/^SCM[0-9a-f]{12}$/.test(w), w);
    words.add(w);
  }
  assert.strictEqual(words.size, 200);
  assert.doesNotThrow(() => p.buildProbe(p.newNonce()));
});

test('ssh is told to ask for nothing, and the command is exactly one argument after the host', () => {
  const probe = p.buildProbe(N);
  const args = p.probeArgs('store-web-1', undefined, probe);
  assert.deepStrictEqual(args.slice(-3), ['--', 'store-web-1', probe]);
  assert.strictEqual(args.filter(a => a === probe).length, 1);
  assert.strictEqual(args[0], '-T', 'no terminal is asked for');
  const opts = args.filter((a, i) => args[i - 1] === '-o');
  assert.strictEqual(opts.length * 2, args.length - 4, 'everything else is -o pairs');
  for (const want of ['BatchMode=yes', 'ConnectTimeout=8', 'ConnectionAttempts=1', 'ControlMaster=no', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no', 'LogLevel=ERROR', 'ServerAliveInterval=5', 'ServerAliveCountMax=2']) {
    assert.ok(opts.includes(want), want);
  }
  assert.ok(!args.some(a => /StrictHostKeyChecking|UserKnownHostsFile|ControlPath|RemoteCommand|PasswordAuthentication/i.test(a) && a !== probe), 'trust and an open shared connection are left as the user has them');
  assert.ok(!args.includes('-t') && !args.includes('-tt') && !args.includes('-v'));
});

test('the config file and RemoteCommand=none are added only when asked for', () => {
  const probe = p.buildProbe(N);
  const file = path.join(os.tmpdir(), 'my configs', 'ssh config');
  const args = p.probeArgs('store-db', file, probe, { remoteCommandNone: true });
  assert.deepStrictEqual(args.slice(0, 3), ['-F', file, '-T']);
  const at = args.indexOf('RemoteCommand=none');
  assert.ok(at > 0 && args[at - 1] === '-o' && at < args.indexOf('--'), 'options come before --');
  assert.deepStrictEqual(args.slice(-3), ['--', 'store-db', probe]);
  assert.ok(!p.probeArgs('store-db', '', probe, { remoteCommandNone: false }).includes('-F'));
});

test('a host name that ssh would read as an option is refused', () => {
  const probe = p.buildProbe(N);
  for (const bad of ['-oProxyCommand=calc', '-F/tmp/x', '--', '-', '']) {
    assert.throws(() => p.probeArgs(bad, undefined, probe), /cannot be used as a host name/, JSON.stringify(bad));
  }
  assert.throws(() => p.probeArgs('store-web-1', undefined, ''), /empty/);
  assert.doesNotThrow(() => p.probeArgs('store-web-1', undefined, probe));
  assert.doesNotThrow(() => p.probeArgs('a-b', undefined, probe));
});

test('the environment for ssh gives English messages and no password window', () => {
  const mine = { PATH: '/usr/bin', HOME: '/home/me', SSH_ASKPASS: '/usr/lib/ssh/ask', Ssh_AskPass: 'x', SSH_ASKPASS_REQUIRE: 'force', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', SSH_AUTH_SOCK: '/tmp/agent.sock', DISPLAY: ':0' };
  const copy = { ...mine };
  const env = p.probeEnv(mine);
  assert.deepStrictEqual(mine, copy, 'the given environment is not changed');
  assert.deepStrictEqual(env, { PATH: '/usr/bin', HOME: '/home/me', SSH_AUTH_SOCK: '/tmp/agent.sock', LANG: 'C', LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' });
  assert.ok(!('SSH_ASKPASS' in env), 'the key is gone, not set to undefined');
});

test('an ssh older than 8.4 gets no DISPLAY: without it, it cannot open its built-in password window', () => {
  // such an ssh ignores SSH_ASKPASS_REQUIRE and, with no terminal, starts its default askpass whenever DISPLAY is set
  const mine = { PATH: '/usr/bin', DISPLAY: ':0', Display: ':1', WAYLAND_DISPLAY: 'wayland-0', SSH_ASKPASS: '/usr/lib/ssh/ask' };
  const env = p.probeEnv(mine);
  assert.deepStrictEqual(env, { PATH: '/usr/bin', WAYLAND_DISPLAY: 'wayland-0', LANG: 'C', LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' });
  assert.deepStrictEqual(p.probeEnv(mine, {}), env);
  assert.deepStrictEqual(p.probeEnv(mine, { keepDisplay: false }), env);
  // a lookup the user asked for on a host with a ProxyCommand: its program may open a browser to log in
  const kept = p.probeEnv(mine, { keepDisplay: true });
  assert.deepStrictEqual(kept, { PATH: '/usr/bin', DISPLAY: ':0', Display: ':1', WAYLAND_DISPLAY: 'wayland-0', LANG: 'C', LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' });
  assert.ok(!('SSH_ASKPASS' in kept), 'the askpass program is never handed on');
});

// ---------------------------------------------------------------- failures

const run = (over) => ({ code: 255, stdout: '', stderr: '', ...over });

test('an answer that arrived is a success, whatever ssh\'s exit code and whatever else it printed', () => {
  assert.strictEqual(p.classifyProbeFailure(run({ code: 0, stdout: sample('01') }), N), undefined);
  assert.strictEqual(p.classifyProbeFailure(run({ code: 255, stdout: sample('01') }), N), undefined, 'a server can exit with 255 itself');
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, stdout: sample('01') }), N), undefined, 'ssh was ended as soon as the answer was complete');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 0, stdout: sample('15'), stderr: '\'exec\' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n' }), N), undefined);
  assert.strictEqual(p.classifyProbeFailure(run({ code: 0, stdout: sample('06'), stderr: 'sudo: a password is required\ncat: /etc/shadow: Permission denied\n' }), N), undefined);
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, error: 'TIMEOUT', stdout: sample('23') }), N), undefined, 'a slow sudo: what arrived is enough');
});

test('ssh\'s own words say why a lookup failed', () => {
  const rows = [
    ['deploy@203.0.113.21: Permission denied (publickey,password).', 'auth'],
    ['deploy@203.0.113.21: Permission denied (publickey).', 'auth'],
    ['Received disconnect from 203.0.113.21 port 22:2: Too many authentication failures\nDisconnected from 203.0.113.21 port 22', 'auth'],
    ['sign_and_send_pubkey: signing failed for ED25519 "/home/me/.ssh/id_ed25519" from agent: agent refused operation\ndeploy@203.0.113.21: Permission denied (publickey).', 'auth'],
    ['Host key verification failed.', 'hostkey'],
    ['No ED25519 host key is known for 203.0.113.21 and you have requested strict checking.\nHost key verification failed.', 'hostkey'],
    ['@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nHost key for 203.0.113.21 has changed and you have requested strict checking.\nHost key verification failed.', 'hostkey-changed'],
    ['Cannot execute command-line and remote command.', 'remote-command'],
    ['ssh: Could not resolve hostname store-web-1.example: nodename nor servname provided, or not known', 'unreachable'],
    ['ssh: connect to host 203.0.113.21 port 22: Connection refused', 'unreachable'],
    ['ssh: connect to host 203.0.113.21 port 22: Operation timed out', 'unreachable'],
    ['ssh: connect to host 203.0.113.21 port 22: Connection timed out', 'unreachable'],
    ['ssh: connect to host 203.0.113.21 port 22: No route to host', 'unreachable'],
    ['ssh: connect to host 203.0.113.21 port 22: Network is unreachable', 'unreachable'],
    ['kex_exchange_identification: Connection closed by remote host\nConnection closed by UNKNOWN port 65535', 'unreachable'],
    ['channel 0: open failed: administratively prohibited: open failed\nstdio forwarding failed\nkex_exchange_identification: Connection closed by remote host', 'unreachable'],
    ['Connection reset by 203.0.113.21 port 22', 'unreachable'],
    ['Timeout, server 203.0.113.21 not responding.', 'unreachable'],
  ];
  for (const [stderr, want] of rows) {
    assert.strictEqual(p.classifyProbeFailure(run({ stderr: stderr + '\r\n' }), N), want, stderr.split('\n')[0]);
  }
});

test('a jump host that refuses the login counts as a login problem, not as an unreachable server', () => {
  const stderr = 'deploy@198.51.100.7: Permission denied (publickey).\nkex_exchange_identification: Connection closed by remote host\nConnection closed by UNKNOWN port 65535\n';
  assert.strictEqual(p.classifyProbeFailure(run({ stderr }), N), 'auth');
});

test('a missing ssh program, a timeout and a server without a normal shell are told apart', () => {
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, error: 'ENOENT' }), N), 'no-ssh');
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, error: 'TIMEOUT' }), N), 'timeout');
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, error: 'TIMEOUT', stdout: 'Welcome\n' + fill('N_NIX\n') }), N), 'timeout', 'it had only just begun to answer');
  assert.strictEqual(p.classifyProbeFailure(run({ code: undefined, error: 'TIMEOUT', stdout: fill('N_NIX\nk=Linux\nu=1000\nN_FILE /etc/os-release\nID=ubuntu\n') }), N), 'timeout', 'too little arrived to store');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 255, stdout: fill('N_NIX\nk=Linux\nu=1000\n'), stderr: 'client_loop: send disconnect: Broken pipe\n' }), N), 'unreachable', 'the connection dropped half-way');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 1, stdout: fill('N_NIX\nk=Linux\nu=1000\n') }), N), 'timeout', 'cut off without a word: try again later');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 1, stdout: sample('21') }), N), 'no-shell', 'a network device');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 0, stdout: sample('21') }), N), 'no-shell');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 1, stdout: 'This account is currently not available.\n' }), N), 'no-shell', 'nologin');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 128, stderr: 'fatal: unrecognized command \'exec sh -c\'\n' }), N), 'no-shell', 'a git-only account');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 1, stderr: 'This service allows sftp connections only.\n' }), N), 'no-shell');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 127, stdout: sample('22'), stderr: 'bash: exec: restricted\nbash: cmd: command not found\n' }), N), 'no-shell', 'a restricted shell');
  assert.strictEqual(p.classifyProbeFailure(run({ code: 255, stdout: '', stderr: '' }), N), 'no-shell');
});

test('an error of ssh itself is not blamed on the server\'s shell', () => {
  assert.strictEqual(p.classifyProbeFailure(run({ stderr: '/home/me/.ssh/config: line 12: Bad configuration option: frobnicate\n/home/me/.ssh/config: terminating, 1 bad configuration options\n' }), N), 'unreachable');
  assert.strictEqual(p.classifyProbeFailure(run({ stderr: 'Unable to negotiate with 203.0.113.21 port 22: no matching host key type found. Their offer: ssh-rsa,ssh-dss\n' }), N), 'unreachable');
});

test('every failure has a plain message that names the host, and a time to wait', () => {
  const kinds = ['no-ssh', 'remote-command', 'auth', 'hostkey', 'hostkey-changed', 'unreachable', 'timeout', 'no-shell'];
  const minute = 60 * 1000;
  const waits = { 'no-ssh': 10 * minute, unreachable: 10 * minute, timeout: 10 * minute, 'no-shell': 24 * 60 * minute, auth: Infinity, hostkey: Infinity, 'hostkey-changed': Infinity, 'remote-command': Infinity };
  for (const kind of kinds) {
    const text = p.probeFailureText(kind, 'store-web-1');
    assert.ok(/^[A-Z\w].*\.$/.test(text) && !text.includes('\n'), `${kind}: whole sentences`);
    assert.ok(text.split(/(?<=\.) (?=[A-Z])/).length <= 2, `${kind}: at most two sentences`);
    assert.ok(kind === 'no-ssh' || text.includes('store-web-1'), `${kind}: names the host`);
    assert.ok(!/undefined|null|\bOS\b|stderr|nonce|sentinel/.test(text), `${kind}: plain words`);
    assert.strictEqual(p.retryAfterMs(kind), waits[kind], kind);
  }
  assert.ok(p.probeFailureText('auth', 'store-db').includes('Set System…'));
  assert.ok(/password or a key passphrase/.test(p.probeFailureText('auth', 'store-db')) && /refused your key/.test(p.probeFailureText('auth', 'store-db')), 'Permission denied (publickey) is also a key the server has no use for');
  assert.ok(p.probeFailureText('hostkey', 'store-db').includes('terminal'));
  assert.ok(p.probeFailureText('hostkey-changed', 'store-db').includes('Test Connection…'));
  assert.ok(!/accept|StrictHostKeyChecking/i.test(kinds.map(k => p.probeFailureText(k, 'x')).join(' ')), 'no advice to weaken host-key checking');
});

test('connecting from here forgets a failure that connecting can cure, and a failed login only after a while', () => {
  const minute = 60 * 1000;
  assert.strictEqual(p.AUTH_RETRY_MS, 10 * minute);
  // a new host: the user answers "yes" in the terminal, and the next look at the host tries again
  assert.strictEqual(p.forgetOnConnect('hostkey', 0), true);
  assert.strictEqual(p.forgetOnConnect('hostkey-changed', 0), true);
  // a server that wants a password fails again every time: not one more failed login per terminal
  assert.strictEqual(p.forgetOnConnect('auth', 0), false);
  assert.strictEqual(p.forgetOnConnect('auth', 10 * minute - 1), false);
  assert.strictEqual(p.forgetOnConnect('auth', 10 * minute), true);
  for (const kind of ['no-ssh', 'remote-command', 'unreachable', 'timeout', 'no-shell']) {
    assert.strictEqual(p.forgetOnConnect(kind, 365 * 24 * 60 * minute), false, kind);
  }
  // every failure that is never retried by itself, other than a RemoteCommand, has this way out
  for (const kind of ['auth', 'hostkey', 'hostkey-changed']) {
    assert.strictEqual(p.retryAfterMs(kind), Infinity, kind);
    assert.strictEqual(p.forgetOnConnect(kind, 24 * 60 * minute), true, kind);
  }
});

test('a lookup that failed on the key while the user was still answering ssh is tried again by itself', () => {
  const second = 1000;
  const minute = 60 * second;
  assert.deepStrictEqual([p.KEY_RETRY_MS, p.KEY_RETRY_FOR_MS], [15 * second, 10 * minute]);
  // Connect in Terminal a minute ago, a look at the host 20 seconds ago that failed on the key: "yes" may have been typed since
  assert.strictEqual(p.retryAfterConnect('hostkey', 20 * second, minute), true);
  assert.strictEqual(p.retryAfterConnect('hostkey-changed', 20 * second, minute), true);
  // not at once: ssh is most likely still waiting at its question
  assert.strictEqual(p.retryAfterConnect('hostkey', 14 * second, minute), false);
  // a failure from before the terminal was opened is forgotten when it opens (forgetOnConnect), not here
  assert.strictEqual(p.retryAfterConnect('hostkey', 2 * minute, minute), false);
  // and not for ever: ten minutes after the terminal was opened it is left alone until the next connect
  assert.strictEqual(p.retryAfterConnect('hostkey', minute, 10 * minute), true);
  assert.strictEqual(p.retryAfterConnect('hostkey', minute, 10 * minute + 1), false);
  // a server that refuses the login is not asked again and again: every try is a failed login in its log
  for (const kind of ['auth', 'no-ssh', 'remote-command', 'unreachable', 'timeout', 'no-shell']) {
    assert.strictEqual(p.retryAfterConnect(kind, 20 * second, minute), false, kind);
  }
});

test('the limits are the agreed ones', () => {
  assert.deepStrictEqual([p.PROBE_TIMEOUT_MS, p.PROBE_TIMEOUT_JUMP_MS, p.PROBE_MAX_OUTPUT, p.OS_FRESH_MS], [20000, 30000, 1048576, 30 * 24 * 3600 * 1000]);
});

// ---------------------------------------------------------------- noticing a stale value

test('the target fingerprint changes when the host points somewhere else, and only then', () => {
  const base = { hostname: '203.0.113.21', user: 'deploy', port: '22', proxyjump: 'none' };
  const key = p.targetKey(base);
  assert.ok(/^[0-9a-f]{16}$/.test(key));
  assert.strictEqual(p.targetKey({ ...base }), key);
  assert.strictEqual(p.targetKey({ hostname: '203.0.113.21', user: 'deploy' }), key, 'port 22 and no jump host are the defaults');
  assert.strictEqual(p.targetKey({ ...base, proxyjump: '' }), key);
  assert.strictEqual(p.targetKey({ ...base, hostname: 'Store-Web-1.Example' }), p.targetKey({ ...base, hostname: 'store-web-1.example' }), 'server names ignore case');
  const changed = [{ ...base, hostname: '203.0.113.22' }, { ...base, user: 'root' }, { ...base, user: 'Deploy' }, { ...base, port: '2222' }, { ...base, proxyjump: 'store-bastion' }, {}];
  const keys = new Set(changed.map(p.targetKey));
  assert.strictEqual(keys.size, changed.length);
  assert.ok(!keys.has(key));
  assert.notStrictEqual(p.targetKey({ hostname: 'a', user: 'b' }), p.targetKey({ hostname: 'ab', user: '' }), 'fields do not run into each other');
  assert.ok(!key.includes('203') && !key.includes('deploy'));
});

// ---------------------------------------------------------------- really running it

const has = cmd => cp.spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd]).status === 0;
if (process.platform !== 'win32') {
  const here = linuxFamily[process.platform];
  const shells = ['sh', ...['bash', 'zsh', 'dash', 'ksh', 'tcsh', 'csh', 'fish'].filter(has)];
  for (const shell of shells) {
    test(`the command really runs when the login shell is ${shell}, and describes this computer`, () => {
      const nonce = p.newNonce();
      // the way sshd starts a command: <login shell> -c <the one string>
      const r = cp.spawnSync(shell, ['-c', p.buildProbe(nonce, { sudo: false })], { encoding: 'utf8', timeout: 30000, env: p.probeEnv(process.env) });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(p.hasEnd(r.stdout, nonce), true);
      assert.ok(!r.stdout.includes(`${nonce}_WIN`), 'exec replaced the shell: the Windows half never ran');
      const got = p.parseProbe(r.stdout, nonce);
      assert.deepStrictEqual([got.ok, got.reason], [true, '']);
      assert.strictEqual(p.classifyProbeFailure({ code: r.status, stdout: r.stdout, stderr: r.stderr }, nonce), undefined);
      if (here) {
        assert.strictEqual(got.family, here);
      }
      assert.strictEqual(got.arch, { x64: 'x64', arm64: 'arm64', arm: 'arm', ia32: 'x86' }[process.arch] ?? got.arch);
      assert.strictEqual(got.priv === 'root', os.userInfo().uid === 0);
      assert.notStrictEqual(got.priv, 'sudo-nopasswd', 'the sudo question was switched off');
      assert.ok(r.stdout.split('\n').includes('z=1'), 'the lists were closed');
      if (process.platform === 'darwin') {
        assert.strictEqual(got.version, cp.execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim());
        assert.deepStrictEqual([got.distro, got.pm, got.init], ['macos', 'brew', 'launchd']);
        assert.strictEqual(got.pmFound, ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].some(f => fs.existsSync(f)) || has('brew'));
      }
      if (process.platform === 'linux') {
        const file = ['/etc/os-release', '/usr/lib/os-release'].find(f => fs.existsSync(f));
        if (file) {
          const id = (p.parseOsRelease(fs.readFileSync(file, 'utf8')).ID ?? '').toLowerCase();
          assert.strictEqual(got.distro, id || 'linux');
        }
        assert.strictEqual(got.init === 'systemd', fs.existsSync('/run/systemd/system'));
      }
      const stored = p.encodeOs(got);
      assert.deepStrictEqual(p.decodeOs(stored), p.toOsInfo(got), stored);
      assert.ok(p.osLabel(p.toOsInfo(got)).length > 2);
    });
  }

  test('rc-file chatter in front of the answer, without a newline, does not confuse a real run', () => {
    const nonce = p.newNonce();
    const r = cp.spawnSync('sh', ['-c', `printf 'Last login: yesterday'; ${p.buildProbe(nonce, { sudo: false })}`], { encoding: 'utf8', timeout: 30000, env: p.probeEnv(process.env) });
    assert.ok(r.stdout.startsWith(`Last login: yesterday${nonce}_NIX\n`));
    assert.strictEqual(p.parseProbe(r.stdout, nonce).ok, true);
  });

  test('a shell that refuses exec gives no-shell, not a made-up system', () => {
    if (!has('bash')) {
      return;
    }
    const nonce = p.newNonce();
    const r = cp.spawnSync('bash', ['-r', '-c', p.buildProbe(nonce, { sudo: false })], { encoding: 'utf8', timeout: 30000, env: p.probeEnv(process.env) });
    assert.ok(/restricted/.test(r.stderr) && !r.stdout.includes(`${nonce}_NIX`), 'exec was refused, so the second half ran as nonsense');
    assert.strictEqual(p.parseProbe(r.stdout, nonce).reason, 'no-shell');
    assert.strictEqual(p.classifyProbeFailure({ code: r.status ?? undefined, stdout: r.stdout, stderr: r.stderr }, nonce), 'no-shell');
  });
}

// The real ssh program, with a made-up config of its own (-F) and a port on this computer that
// nothing listens on: no server is contacted and the user's own ssh files are not read.
if (process.platform !== 'win32' && has('ssh')) {
  const withConfig = fn => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshm-probe-'));
    try {
      const file = path.join(dir, 'config');
      fs.writeFileSync(file, 'Host store-web-1\n  HostName 127.0.0.1\n  Port 1\n  User deploy\n\nHost store-tmux\n  HostName 127.0.0.1\n  Port 1\n  RequestTTY yes\n  RemoteCommand tmux attach\n  LocalForward 8080 127.0.0.1:80\n');
      fn(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const ssh = (args) => {
    const r = cp.spawnSync('ssh', args, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'], env: p.probeEnv(process.env) });
    return { code: r.status ?? undefined, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : r.error?.code };
  };

  test('the real ssh accepts every option, asks for no terminal, and keeps host-key checking as it was', () => {
    withConfig(file => {
      const args = p.probeArgs('store-tmux', file, p.buildProbe(N), { remoteCommandNone: true });
      const g = ssh(['-G', ...args]);
      assert.strictEqual(g.code, 0, g.stderr);
      const eff = Object.fromEntries(g.stdout.split('\n').map(l => l.split(' ')).filter(w => w.length === 2));
      assert.deepStrictEqual(
        [eff.batchmode, eff.clearallforwardings, eff.permitlocalcommand, eff.forwardagent, eff.loglevel, eff.connecttimeout, eff.connectionattempts],
        ['yes', 'yes', 'no', 'no', 'ERROR', '8', '1'],
      );
      assert.ok(['false', 'no'].includes(eff.requesttty), '-T wins over RequestTTY yes');
      assert.ok(['false', 'no'].includes(eff.controlmaster));
      const plain = Object.fromEntries(ssh(['-G', '-F', file, 'store-tmux']).stdout.split('\n').map(l => l.split(' ')).filter(w => w.length === 2));
      assert.strictEqual(eff.stricthostkeychecking, plain.stricthostkeychecking, 'host-key checking is whatever the config says');
      assert.strictEqual(eff.userknownhostsfile, plain.userknownhostsfile);
      assert.strictEqual(eff.controlpath, plain.controlpath, 'an open shared connection can still be reused');
    });
  });

  test('the real ssh: a closed port is "unreachable", and a RemoteCommand is refused until it is switched off', () => {
    withConfig(file => {
      const nonce = p.newNonce();
      const probe = p.buildProbe(nonce);
      assert.strictEqual(p.classifyProbeFailure(ssh(p.probeArgs('store-web-1', file, probe)), nonce), 'unreachable');
      const refused = ssh(p.probeArgs('store-tmux', file, probe));
      assert.ok(/Cannot execute command-line and remote command/.test(refused.stderr), refused.stderr);
      assert.strictEqual(p.classifyProbeFailure(refused, nonce), 'remote-command');
      assert.strictEqual(p.classifyProbeFailure(ssh(p.probeArgs('store-tmux', file, probe, { remoteCommandNone: true })), nonce), 'unreachable', 'it got as far as connecting');
    });
  });
}

console.log(`\n${n} tests passed`);
