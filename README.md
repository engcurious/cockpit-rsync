# Cockpit rsync

A lightweight [Cockpit](https://cockpit-project.org/) extension for managing file synchronization tasks using [rsync](https://rsync.samba.org/).

Create, preview, run and monitor synchronization tasks directly from the Cockpit web interface.

[![Cockpit rsync tasks](docs/screenshots/cockpit-rsync-tasks.png)](docs/screenshots/cockpit-rsync-tasks.png)

## Features

- Create, edit and delete synchronization tasks.
- Synchronize multiple source directories to a single destination.
- Configure rsync options.
- Preview changes before synchronization.
- Run and stop tasks manually.
- Schedule automatic synchronization.
- Monitor execution status and upcoming runs.

## Installation

Download the appropriate package from [GitHub Releases](https://github.com/engcurious/cockpit-rsync/releases/latest).

| Distribution | Package |
|---|---|
| Fedora 44, 45 · RHEL 10 · AlmaLinux 10 · Rocky Linux 10 | [RPM](https://github.com/engcurious/cockpit-rsync/releases/download/1.1/cockpit-rsync-1.1-1.noarch.rpm) |
| RHEL 9 · AlmaLinux 9 · Rocky Linux 9 | [RPM (EL9)](https://github.com/engcurious/cockpit-rsync/releases/download/1.1/cockpit-rsync-1.1-1.el9.noarch.rpm) |
| Debian 13 · Ubuntu 24.04, 26.04 | [DEB](https://github.com/engcurious/cockpit-rsync/releases/download/1.1/cockpit-rsync_1.1-1_all.deb) |

After installation, open **Cockpit → Tools → File synchronization**.

## How it works

Each synchronization task is stored as a native systemd user service and executed using rsync. Scheduled tasks use systemd user timers.

Tasks remain accessible and manageable through standard Linux tools, independently of the Cockpit interface.

No additional background daemon or database is required.

## Project status

Currently under active development. Local synchronization is supported. Remote synchronization is planned for a future release.

## License

Original cockpit-rsync source code is licensed under the [GNU Lesser General Public License, version 2.1 or later](LICENSE).

Third-party components have their own licenses. See [LICENSES/](LICENSES/) and [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) for license texts and attribution.