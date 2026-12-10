#!/bin/bash
# Stand-in for ssh in tests. `-O check` succeeds unless FAKE_SSH_MASTER=0;
# otherwise the last argument runs in bash, as the remote shell would run it.
for a in "$@"; do
  if [ "$a" = "-O" ]; then [ "${FAKE_SSH_MASTER:-1}" = 1 ]; exit; fi
done
exec bash -c "${@: -1}"
