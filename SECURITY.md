# Security policy

## Reporting a problem

Please report security problems privately, using the repository's
"Report a vulnerability" option on the Security tab, rather than a public issue.
Include what you did, what you expected and what happened. You will get a reply
as soon as the maintainer can read it; there is no fixed response time.

## Design rules this project keeps

- The collector runs as the logged-in user and is never run as root. It is read from
  a folder the user can write to, so running it with privileges would let any program
  running as that user gain root. Do not change this without moving the code to a
  root-owned location.
- Everything shown in the page is HTML-escaped. Process names are chosen freely by
  any local user, so they are treated as hostile input.
- Service names read from cgroup paths must match `[A-Za-z0-9:_.@-]+.service` before
  they are used in a link.
- No shell is used with data from the machine; commands are fixed argument lists.
- History files are mode 0600 in a 0700 directory and are never written through a
  symlink.
- The command line of a process is untrusted and may hold secrets. The AI servers card
  reads only the flags listed in `MODEL_FLAGS`, `PORT_FLAGS` and `CTX_FLAGS` in the
  collector, cleans each value (no control characters, file paths cut to the file name,
  at most 120 characters), and never passes on the raw command line. The environment of a
  process is never read.
- Stop and Force stop send TERM or KILL to one process, through a fixed script that gets
  the pid, the process's start time and the signal as arguments. It checks they are digits
  (or TERM/KILL) and that the pid still has the start time the page showed, so a reused
  pid is never signalled. It runs as the logged-in user, so only that user's processes can
  be stopped, and the page asks for confirmation first.
- The "Unload in Unsloth Studio" link is a plain link to the app's own page, built from the
  browser's host name and the app's port; the page sends nothing to it and holds no login.
- No dependencies, no network access.
