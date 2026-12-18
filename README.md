# cockpit-rsync

A Cockpit interface for rsync. The current page is a placeholder; file
synchronization is not yet implemented.

Development requires Cockpit, rsync, Node.js, npm, gettext and make.
Run `make` to build, then `make devel-install` to link the page into your
user account. Reload Cockpit and select **rsync** under Tools.
Use `make devel-uninstall` to remove the link.

Run `make codecheck` for static checks, `make check` for VM-based browser
tests and `make rpm` to build the RPM.

Based on the [Cockpit Starter Kit](https://github.com/cockpit-project/starter-kit).
See [LICENSE](LICENSE).
