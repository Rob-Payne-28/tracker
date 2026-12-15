# LXC images (Proxmox VE and Incus/LXD)

Tracker ships as a ready-to-run system container. Each image contains:

- a minimal Ubuntu 24.04 (default) or Debian 12 root filesystem with systemd
- the official Node.js 22 runtime, checksum-verified against nodejs.org's published SHA-256 list during the build
- Tracker (server, web app and learning content) in `/opt/tracker`
- the `tracker` system user and the `tracker.service` systemd unit, enabled at boot
- configuration in `/etc/tracker/tracker.env`, data in `/var/lib/tracker`

## Get the images

**From CI:** every CI run on `main` and on pull requests uploads a `tracker-lxc-images` artifact. You'll find it on the workflow run's page.

**Build them yourself**, as root on a Debian or Ubuntu host:

```sh
sudo apt-get install -y mmdebstrap zstd xz-utils curl nodejs npm   # Node 22+ to build the app
sudo packaging/lxc/build.sh --test                 # Ubuntu 24.04, amd64
sudo packaging/lxc/build.sh --distro debian --test # Debian 12
```

The outputs land in `dist/lxc/`:

| File | Use with |
|---|---|
| `tracker-<version>-<distro>-<suite>-<arch>.tar.zst` | Proxmox VE (container template) |
| `tracker-<version>-<distro>-<suite>-<arch>.incus.tar.xz` | Incus / LXD (unified image) |
| `tracker-<version>-<distro>-<suite>-<arch>.sha256` | Checksums |

`--test` checks the image before it is packaged, without booting a container. It runs Tracker inside the image's root filesystem as the `tracker` user, using the image's own Node.js, and probes it. Run `packaging/lxc/smoke-test.sh <file.tar.zst>` to check a finished template the same way.

## Proxmox VE

```sh
# On the Proxmox host:
cp tracker-*-ubuntu-noble-amd64.tar.zst /var/lib/vz/template/cache/
pct create 120 local:vztmpl/tracker-1.0.0-ubuntu-noble-amd64.tar.zst \
  --hostname tracker --ostype ubuntu --unprivileged 1 --features nesting=1 \
  --cores 1 --memory 512 --rootfs local-lvm:4 \
  --net0 name=eth0,bridge=vmbr0,ip=dhcp
pct start 120
pct exec 120 -- nano /etc/tracker/tracker.env      # set BASE_URL
pct exec 120 -- systemctl restart tracker
```

You can also create the container in the web UI: **Create CT → Template**, then choose the uploaded file. Use `--ostype debian` for the Debian image. Proxmox writes the container's network settings into the image, so DHCP or static addresses set in Proxmox apply as usual.

## Incus / LXD

```sh
incus image import tracker-*-ubuntu-noble-amd64.incus.tar.xz --alias tracker
incus launch tracker tracker
incus exec tracker -- nano /etc/tracker/tracker.env   # set BASE_URL
incus exec tracker -- systemctl restart tracker
incus list tracker                                     # find its address; Tracker listens on :3000
```

For LXD, use the same commands with `lxc` instead of `incus`.

## After the first boot

1. Open `http://<container-ip>:3000`. The first account you create becomes the administrator.
2. Set `BASE_URL` in `/etc/tracker/tracker.env` to the URL people will use, then run `systemctl restart tracker`.
3. To put Tracker behind Traefik with single sign-on, see [traefik.md](traefik.md). Set `AUTH_PROXY_TRUSTED_PROXIES` to the Traefik host's IP.

Day-to-day operations:

| Task | Command |
|---|---|
| Status and logs | `systemctl status tracker`, `journalctl -u tracker -f` |
| Back up (online) | `sqlite3 /var/lib/tracker/tracker.db ".backup '/root/tracker.db'"` plus `/var/lib/tracker/uploads/` |
| Back up (container) | Proxmox `vzdump`, or `incus snapshot create tracker` / `incus export tracker` |
| Upgrade | Build or download a new image, create a new container from it, then move `/var/lib/tracker` across (or mount it as a separate volume from the start). Database migrations run automatically at startup |

## Hardening

The unit file only uses sandboxing options that work in unprivileged containers without nesting. With `nesting=1` (the Proxmox default for new containers), you can add more:

```sh
systemctl edit tracker
# [Service]
# ProtectSystem=strict
# ReadWritePaths=/var/lib/tracker
# PrivateTmp=yes
# ProtectHome=yes
```
