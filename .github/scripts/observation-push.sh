#!/bin/sh
set -eu
for attempt in 1 2 3; do
  if git pull --rebase -q origin master && git push -q origin HEAD; then exit 0; fi
  if [ "$attempt" != 3 ]; then sleep "$((attempt * 5))"; fi
done
echo "::error::Observation was not confirmed in the remote repository" >&2
exit 1
