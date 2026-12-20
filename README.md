# cockpit-rsync

A Cockpit interface for rsync. On **Create task**, use **Preview changes**
to compare existing, non-overlapping local directories without writing files.
Include subdirectories must be enabled. A trailing slash copies only the
source directory's contents in the preview. While scanning, the preview shows
elapsed time, changes detected and the total size of new and updated regular
files (not transfer bytes). Totals cover all changes; the table shows the first
100. **Create** saves a local task as a systemd user service without starting
or enabling it. A preview is optional. The **Tasks** tab shows saved tasks
with their ordered sources, destination and local creation date and time.
For verified tasks, **Status** follows the systemd user service live, including
changes started outside Cockpit. **Idle** means there is no current run or
known outcome. **Unknown** means the state could not be determined.
Outcomes are not saved: a completed service may return to Idle on reopening
the tab. Leaving the tab does not stop a running service.
Format 2 services store the host's UTC creation time in a `# Created:` comment
that survives edits. Earlier development services lack this information and
must be manually removed and recreated; they are not converted automatically.
Tasks with unsupported or invalid services stay in the table without actions.
Select the warning or error icon to see why. If the name cannot be verified,
the table shows the service filename instead.
Use a verified task's actions menu to preview it or choose **Edit**.
Previewing unsaved changes does not save them.
**Save changes** updates the existing service and reloads the systemd user
manager without starting the task. Running tasks in Cockpit is not yet available.

Development requires Cockpit, rsync, Node.js, npm, gettext and make.
Run `make` to build, then `make devel-install` to link the page into your
user account. Reload Cockpit and select **rsync** under Tools.
Use `make devel-uninstall` to remove the link.

Run `make codecheck` for static checks, `make check` for VM-based browser
tests and `make rpm` to build the RPM.
Run `node --experimental-strip-types node_modules/.bin/qunit test/tasks.js test/task-storage.js test/task-execution.js`
with Node.js 22.15+ to test service conversion, storage and monitoring offline.

Based on the [Cockpit Starter Kit](https://github.com/cockpit-project/starter-kit).
See [LICENSE](LICENSE).
