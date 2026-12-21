# Cockpit rsync

A lightweight [Cockpit](https://cockpit-project.org/) extension for managing file synchronization tasks using [rsync](https://rsync.samba.org/).

Create, preview, run and monitor synchronization tasks directly from the Cockpit web interface.

## Features

- Create and edit manual or scheduled synchronization tasks.
- Synchronize multiple source directories to a single destination.
- Configure rsync options.
- Preview changes before synchronization.
- Start and stop tasks.
- Monitor execution status in real time.

## How it works

Each synchronization task is stored as a native systemd user service and executed using rsync. Tasks remain accessible and manageable through standard Linux tools, independently of the Cockpit interface.

No additional background daemon or database is required.

If Cockpit loses the reply while creating a task, it checks the original service once without writing it again. If creation remains uncertain, note the task ID and check the Tasks page before creating another task. Refreshing or leaving the form clears the draft and recovery information.

## Scheduled tasks

Adding a schedule creates a persistent systemd user timer. All rules use server-local time. The user manager must be running for the timer to fire. A missed run can start when the timer becomes active again, including after login. Cockpit does not enable lingering. On systemd versions before 257, a task that runs longer than its interval may run again immediately after it finishes.

Before saving or starting a task manually, Cockpit resolves the source and destination directories and rejects overlapping paths. The service uses the original paths to preserve rsync semantics. Scheduled runs invoke rsync directly, so they do not repeat those checks. A missing or changed mount can redirect writes to an underlying directory. Retargeted symbolic links can redirect either path or cause overlap. Bind mounts can also hide overlap from path comparisons. Use stable directories with trusted ownership. For removable or network storage, verify mount identity and path separation at execution time before relying on unattended runs.

## Project status

Currently under active development. Local synchronization is supported. Remote synchronization is planned for a future release.
