#!/bin/bash
# Fail closed on missing, malformed, future or stale tickets.
lease_valid() {
  local file=${1:-/run-wxdesk/mounts.ready} now stamp extra
  [[ -f $file && ! -L $file ]] || return 1
  IFS=' ' read -r stamp profile_id exchange_id extra < "$file" || return 1
  [[ $stamp =~ ^[1-9][0-9]{9}$ && -z $extra &&
     $profile_id =~ ^[0-9]+:[0-9]+$ && $exchange_id =~ ^[0-9]+:[0-9]+$ ]] || return 1
  now=$(date +%s)
  (( stamp<=now && now-stamp<=50 ))
}
mounts_match() {
  [[ -d $1 && -d $2 && ! -L $1 && ! -L $2 &&
     $(stat -c '%d:%i' -- "$1") == "$profile_id" &&
     $(stat -c '%d:%i' -- "$2") == "$exchange_id" ]]
}
