# Cockpit rsync

A lightweight [Cockpit](https://cockpit-project.org/) extension for managing file synchronization tasks using [rsync](https://rsync.samba.org/).

Create, preview, run and monitor synchronization tasks directly from the Cockpit web interface.

[![Cockpit Rsync tasks](docs/screenshots/cockpit-rsync-tasks.png)](docs/screenshots/cockpit-rsync-tasks.png)

## Features

- Create and edit synchronization tasks.
- Synchronize multiple source directories to a single destination.
- Configure rsync options.
- Preview changes before synchronization.
- Start and stop tasks.
- Monitor execution status in real time.

## How it works

Each synchronization task is stored as a native systemd user service and executed using rsync. Tasks remain accessible and manageable through standard Linux tools, independently of the Cockpit interface.

No additional background daemon or database is required.

## Project status

Currently under active development. Local synchronization is supported, with remote synchronization and scheduling planned for future releases.