// The script that runs inside the VM. The page writes it to /run.sh on the
// 9p mount (/mnt/oci) and runs it as
//
//   sh /mnt/oci/run.sh <image key> <tmpfs size in MiB> <shell|systemd>
//
// It unpacks the mirrored root filesystem into a tmpfs, mounts /proc, /sys
// and /dev, and either starts a shell or boots the image's own init
// (systemd) in a PID namespace and then attaches the shell, like docker run
// plus docker exec.
export const RUN_SCRIPT = `#!/bin/sh
set -eu
key=$1
size_mb=$2
mode=
[ "$#" -lt 3 ] || mode=$3
[ -n "$mode" ] || mode=shell
oci=/mnt/oci/$key
root=/rgos
term=$TERM
[ -n "$term" ] || term=xterm-256color

i=0
until [ -e "$oci/rootfs.tar.gz" ]; do
	i=$((i + 1))
	if [ "$i" -ge 600 ]; then
		echo "kw: $oci/rootfs.tar.gz did not appear" >&2
		exit 1
	fi
	sleep 0.1
done

echo "kw: unpacking $key..." >&2
mkdir -p "$root"
mount -t tmpfs -o "size=$size_mb"M,mode=755 tmpfs "$root"
# The tar takes a while; say so every 5 s, so the page does not look stuck.
# busybox sh does not maintain SECONDS, so count the sleeps instead.
tar -xzf "$oci/rootfs.tar.gz" -C "$root" &
tarpid=$!
n=0
while kill -0 "$tarpid" 2>/dev/null; do
	sleep 5
	n=$((n + 5))
	kill -0 "$tarpid" 2>/dev/null && echo "kw: still unpacking $key ($n s)..." >&2
done
if ! wait "$tarpid"; then
	echo "kw: unpacking $key failed" >&2
	exit 1
fi

for m in proc sys dev; do
	mkdir -p "$root/$m"
done

# tmux and other programs that open a pty need devpts (and /dev/shm). They
# are mounted here, in the base, so the rbind of /dev below carries them in.
mkdir -p /dev/pts /dev/shm
mountpoint -q /dev/pts || mount -t devpts devpts /dev/pts 2>/dev/null || true
mountpoint -q /dev/shm || mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /dev/shm 2>/dev/null || true

# DNS: the guest's network stack answers at 10.0.2.3. Use the base's
# resolv.conf when it has one, so the image does not keep a systemd-resolved
# stub (127.0.0.53) that nothing answers in the chroot.
rm -f "$root/etc/resolv.conf"
if [ -s /etc/resolv.conf ]; then
	cp /etc/resolv.conf "$root/etc/resolv.conf"
else
	echo "nameserver 10.0.2.3" > "$root/etc/resolv.conf"
fi

shell=/usr/bin/zsh
[ -x "$root$shell" ] || shell=/bin/bash
[ -x "$root$shell" ] || shell=/bin/sh

priv=
if [ -d "$root/home/gbraad" ] && [ -x "$root/usr/bin/setpriv" ] &&
	chroot "$root" /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups \
		/usr/bin/true 2>/dev/null; then
	priv=yes
fi

if [ "$mode" != systemd ]; then
	mount -t proc proc "$root/proc"
	mount -t sysfs sysfs "$root/sys"
	mount -o rbind /dev "$root/dev" 2>/dev/null || true
	echo "kw: $key ready, starting $shell" >&2
	if [ -n "$priv" ]; then
		exec chroot "$root" /usr/bin/env -i HOME=/home/gbraad USER=gbraad LOGNAME=gbraad SHELL="$shell" TERM="$term" PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups "$shell" -l
	fi
	exec chroot "$root" /usr/bin/env -i HOME=/root USER=root LOGNAME=root SHELL="$shell" TERM="$term" PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin "$shell" -l
fi

# systemd is PID 1 or it is not systemd. Start /sbin/init in a namespace of
# its own (PID, mount, UTS, IPC), with cgroup2 and /dev from the base.
echo "kw: starting systemd in $key..." >&2
mkdir -p /sys/fs/cgroup "$root/sys/fs/cgroup" "$root/var/log"
mountpoint -q /sys/fs/cgroup || mount -t cgroup2 cgroup2 /sys/fs/cgroup 2>/dev/null || true

# The page attaches its own shell on the console. A getty there would fight
# it, and the generated one makes systemd wait for dev-hvc0.device, which
# never gets the udev tag it wants.
mkdir -p "$root/etc/systemd/system" "$root/etc/systemd/system.conf.d"
ln -sf /dev/null "$root/etc/systemd/system/serial-getty@hvc0.service"
ln -sf /dev/null "$root/etc/systemd/system/console-getty.service"
ln -sf /dev/null "$root/etc/systemd/system/systemd-resolved.service"
printf '[Manager]\nDefaultDeviceTimeoutSec=10\n' > "$root/etc/systemd/system.conf.d/kw-device-timeout.conf"

cat > /rgos/nsinit.sh <<'NS'
#!/bin/sh
set -e
root=$1
mount -t proc proc "$root/proc"
mount -t sysfs sysfs "$root/sys"
mkdir -p "$root/sys/fs/cgroup"
mount --bind /sys/fs/cgroup "$root/sys/fs/cgroup" 2>/dev/null || true
mount -o rbind /dev "$root/dev"
# The outer script cannot see systemd's mounts from its own namespace, so
# this watcher, which is inside the namespace, marks when systemd's /run is
# there. The marker is a file on the shared tmpfs (/rgos).
(
	i=0
	while [ ! -e "$root/run/systemd/system" ]; do
		i=$((i + 1))
		[ "$i" -lt 1200 ] || break
		sleep 0.1
	done
	touch /rgos/systemd.up
) &
exec chroot "$root" /sbin/init
NS
chmod +x /rgos/nsinit.sh

rm -f /rgos/systemd.up
unshare --pid --mount --uts --ipc --fork /bin/sh /rgos/nsinit.sh "$root" > "$root/var/log/kw-systemd.log" 2>&1 &
parent=$!

# Wait for the marker. This costs no process per try and it is bounded, so
# a systemd that does not start fails with its log instead of a silent wait.
echo "kw: waiting for systemd..." >&2
i=0
while [ "$i" -lt 1200 ]; do
	[ -e /rgos/systemd.up ] && break
	[ -e "/proc/$parent" ] || break
	i=$((i + 1))
	[ $((i % 100)) -ne 0 ] || echo "kw: still waiting for systemd ($((i / 10))s)" >&2
	sleep 0.1
done

if [ ! -e /rgos/systemd.up ]; then
	echo "kw: systemd did not come up within 120s; log:" >&2
	tail -30 "$root/var/log/kw-systemd.log" >&2 || true
	exit 1
fi

# The pid for nsenter: the child of the unshare process, which is PID 1 in
# the new namespace. (NSpid is not usable here: the guest's /proc and the
# child namespace disagree about it.)
pid=$(awk '{ print $1; exit }' "/proc/$parent/task/$parent/children" 2>/dev/null)
if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
	echo "kw: systemd is up but its pid is not reachable; log:" >&2
	tail -30 "$root/var/log/kw-systemd.log" >&2 || true
	exit 1
fi

echo "kw: systemd is up, opening a shell (log: /var/log/kw-systemd.log)" >&2
if [ -n "$priv" ]; then
	exec nsenter -t "$pid" -p -m -u -i chroot "$root" /usr/bin/env -i HOME=/home/gbraad USER=gbraad LOGNAME=gbraad SHELL="$shell" TERM="$term" PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups "$shell" -l
fi
exec nsenter -t "$pid" -p -m -u -i chroot "$root" /usr/bin/env -i HOME=/root USER=root LOGNAME=root SHELL="$shell" TERM="$term" PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin "$shell" -l
`;
